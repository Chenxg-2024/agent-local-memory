// Pi 写前治理 gate：拦截对 AGENTS.md/progress.md/docs/资产台账.md 的写入。
// 安装：复制到 ~/.pi/agent/extensions/project-governance-gate.ts。
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

// 运行时路径不得写死作者机器；按用户指针解析，找不到才回退默认目录。
function resolveMemoryCli(): string {
  const home = homedir();
  for (const p of [join(home, ".config", "agent-local-memory", "runtime.json"), join(home, ".agent-memory", "runtime.json")]) {
    try {
      const j = JSON.parse(readFileSync(p, "utf8"));
      if (j && j.path) return join(String(j.path), "engine", "cli.mjs");
    } catch {}
  }
  return join(home, ".config", "opencode", "plugins", "agent-local-memory", "engine", "cli.mjs");
}

const MEMORY_CLI = resolveMemoryCli();
const GOVERNANCE_FILES = ["AGENTS.md", "progress.md", "docs/资产台账.md", "docs\\资产台账.md"];

export default function (pi: ExtensionAPI) {
  pi.on("tool_call", async (event: any) => {
    const input = JSON.stringify((event && event.input) || {});
    if (!GOVERNANCE_FILES.some((name) => input.includes(name))) return undefined;
    const cwd = process.cwd();
    try {
      const r = await (pi as any)["exec"]("node", [MEMORY_CLI, "governance", "check", "--no-coverage", "--project", cwd, "--json"], {
        timeout: 5000,
      });
      if (!r || r.code !== 0) {
        return {
          block: true,
          reason: "项目治理检查未通过，拒绝写三件套：" + String((r && r.stdout) || "").slice(0, 500),
        };
      }
    } catch (err) {
      return { block: true, reason: "项目治理检查失败，拒绝写三件套：" + String(err) };
    }
    return undefined;
  });
}
