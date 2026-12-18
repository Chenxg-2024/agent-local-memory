// 版本唯一来源：project-meta.json；package.json 只做兜底，避免多处硬编码。
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

function readJson(file) {
  try {
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

export const META = readJson(join(root, "project-meta.json")) || {};
const pkg = readJson(join(root, "package.json")) || {};

export const VERSION = String(META.version || pkg.version || "0.0.0");
export const PRODUCT = String(META.product || "agent-memory");
export const AGENTS = Array.isArray(META.agents) ? META.agents.slice() : ["opencode", "codex", "workbuddy", "pi", "loomy", "hermes"];
export const DEFAULTS = Object.assign(
  { target: "all", withMcp: false, disableOld: true, guiPort: 8784, dataDir: "~/.agent-memory" },
  META.defaults && typeof META.defaults === "object" ? META.defaults : {},
);
