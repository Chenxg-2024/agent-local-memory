// 1.5.11-fixed：系统 Node 优先 / 包内 Node 兜底 的纯规则（安装器与门禁共用口径）。
export const MIN_NODE_VERSION = "22.5.0";

export function parseNodeVersion(v) {
  const m = String(v || "").trim().replace(/^v/i, "").match(/^(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!m) return null;
  return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3] || 0) };
}

export function isSupportedNodeVersion(v) {
  const p = parseNodeVersion(v);
  if (!p) return false;
  if (p.major > 22) return true;
  if (p.major === 22) return p.minor >= 5;
  return false;
}

/** 选择模式：强制包内/系统不可用/缺失 -> bundled；系统满足 >=22.5.0 -> system；否则 none。 */
export function chooseNodeMode({ systemPath = "", systemVersion = "", bundledExists = false, forceBundled = false } = {}) {
  if (!forceBundled && systemPath && isSupportedNodeVersion(systemVersion)) {
    return { mode: "system", nodePath: systemPath, version: String(systemVersion || "") };
  }
  if (bundledExists) return { mode: "bundled", nodePath: "runtime/win32-x64/node.exe", version: "" };
  return { mode: "none", nodePath: "", version: "" };
}

export function validateSystemNodeMarker(marker) {
  if (!marker || typeof marker !== "object") return { ok: false, reason: "marker 非法" };
  if (marker.mode !== "system") return { ok: false, reason: "mode 不是 system" };
  if (!marker.path) return { ok: false, reason: "缺少 path" };
  if (!isSupportedNodeVersion(marker.version)) return { ok: false, reason: "记录版本 < " + MIN_NODE_VERSION + ": " + String(marker.version || "") };
  return { ok: true, reason: "" };
}
