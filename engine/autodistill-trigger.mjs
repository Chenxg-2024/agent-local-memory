// 1.5.12 P0 第二批：轻量自动蒸馏触发（异步、节流、失败跳过，不阻塞 context/hook）。
import { spawn } from "node:child_process";
import { statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PATH = fileURLToPath(new URL("./cli.mjs", import.meta.url));
export const AUTODISTILL_THROTTLE_MS = 300000;

export function maybeAutoDistill(dataDir, projectDir, opts = {}) {
  const dir = dataDir ? resolve(String(dataDir)) : "";
  const project = projectDir ? resolve(String(projectDir)) : "";
  if (!dir || !project) return { spawned: false, reason: "missing-dir-or-project" };
  try {
    const stamp = join(dir, "autodistill.stamp");
    let mtime = 0;
    try {
      mtime = statSync(stamp).mtimeMs;
    } catch {}
    const now = Date.now();
    const throttle = Number(opts.throttleMs) >= 0 ? Number(opts.throttleMs) : AUTODISTILL_THROTTLE_MS;
    if (mtime && now - mtime < throttle) return { spawned: false, reason: "throttled" };
    writeFileSync(stamp, String(now), "utf8");
    const child = spawn(
      process.execPath,
      [CLI_PATH, "distill", "auto", "--apply", "--p5-only", "--data-dir", dir, "--project", project],
      { detached: true, stdio: "ignore", windowsHide: true },
    );
    child.on("error", () => {});
    child.unref();
    return { spawned: true };
  } catch {
    return { spawned: false, reason: "error" };
  }
}
