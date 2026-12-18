// 1.4.8 整改（T14/T15）：运行时守卫 —— 陈旧进程判定 + 插件重载事件。
// 纯函数便于测试；进程枚举失败一律静默（不影响 doctor/插件启动）。
import { appendFileSync, mkdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

/** 判定启动时间早于插件文件修改时间的宿主进程（可能仍跑旧代码）。 */
export function judgeStaleProcesses(procs, pluginMtimeMs) {
  const list = Array.isArray(procs) ? procs : [];
  const mtime = Number(pluginMtimeMs) || 0;
  const stale = list.filter((p) => p && p.startedAt && mtime > 0 && Number(p.startedAt) < mtime);
  return { stale, ok: stale.length === 0, checked: list.length };
}

/** 插件入口文件的修改时间（毫秒）；失败返回 0。 */
export function pluginMtime() {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    return statSync(join(here, "..", "local-memory.ts")).mtimeMs;
  } catch {
    return 0;
  }
}

/** 列出本机 OpenCode 相关进程（Windows）；其他平台或失败返回 []。 */
export function listHostProcesses() {
  if (process.platform !== "win32") return [];
  try {
    const script = "Get-Process | Where-Object { $_.ProcessName -match 'opencode' } | ForEach-Object { try { [pscustomobject]@{ pid=$_.Id; name=$_.ProcessName; startedAt=$_.StartTime.ToUnixTimeMilliseconds() } } catch {} } | ConvertTo-Json -Compress";
    const raw = execFileSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 8000, windowsHide: true });
    const text = String(raw || "").trim();
    if (!text) return [];
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}

/** 记录一次插件重载（宿主监听插件文件，任何文件变化都可能触发）。 */
export function appendReloadEvent(dir, entry) {
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, "plugin-reload.jsonl"), JSON.stringify({ at: new Date().toISOString(), ...(entry || {}) }) + "\n", "utf8");
    return true;
  } catch {
    return false;
  }
}
