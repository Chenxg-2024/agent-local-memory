// 安全编辑 Loomy opencode.json：保留其他配置，只增删 agent-memory MCP/plugin
import { readFileSync, writeFileSync } from "node:fs";

const [configPath, nodeExe, mcpServer, dataDir, removeArg] = process.argv.slice(2);
const remove = String(removeArg || "").toLowerCase() === "true";
const cfg = JSON.parse(readFileSync(configPath, "utf8"));
if (Array.isArray(cfg.plugin)) cfg.plugin = cfg.plugin.filter((x) => !String(x).includes("agent-memory"));
cfg.mcp = cfg.mcp && typeof cfg.mcp === "object" ? cfg.mcp : {};
if (remove) {
  delete cfg.mcp["agent-memory"];
} else {
  cfg.mcp["agent-memory"] = {
    type: "local",
    command: [nodeExe, mcpServer, "--agent", "loomy", "--data-dir", dataDir],
    enabled: true,
  };
}
writeFileSync(configPath, JSON.stringify(cfg, null, 2), "utf8");
console.log("loomy config updated");
