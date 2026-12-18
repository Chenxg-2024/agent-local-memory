// 统一 tar 调用：优先 Windows 自带 C:\Windows\System32\tar.exe（bsdtar），
// 避免 PATH 里 Git/MSYS 的 GNU tar 把 C:\... 当成“远端主机 C”而报
// "Cannot connect to C: resolve failed"。
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const WIN_TAR = join("C:\\Windows", "System32", "tar.exe");

export function tarBin() {
  if (process.platform === "win32" && existsSync(WIN_TAR)) return WIN_TAR;
  return "tar";
}

/**
 * 同步执行 tar；失败抛错（带 stderr）。
 * 对 GNU tar 的盘符误判做一次 `--force-local` 重试。
 */
export function runTar(args, opts = {}) {
  const base = Object.assign(
    { encoding: "utf8", maxBuffer: 256 * 1024 * 1024, windowsHide: true },
    opts,
  );
  const bin = tarBin();
  let r = spawnSync(bin, args, base);
  if (r.error && bin !== "tar") r = spawnSync("tar", args, base);
  if (r.error) throw new Error("无法调用 tar: " + String(r.error));
  if (r.status !== 0) {
    const msg = String(r.stderr || r.status || "");
    if (/Cannot connect to|resolve failed/i.test(msg)) {
      const retry = spawnSync(bin, ["--force-local", ...args], base);
      if (!retry.error && retry.status === 0) return retry.stdout;
    }
    throw new Error("tar 失败: " + msg);
  }
  return r.stdout;
}