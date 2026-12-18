// 1.4.7：给 Codex/WorkBuddy 等宿主合并 UserPromptSubmit hook，保留原有 hooks。
// 用法：node tools/add-prompt-hook.mjs <settings.json> <host> <launcher.mjs>
import { existsSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";

const [settingsPath, hostArg, launcherArg, nodeArg] = process.argv.slice(2);
if (!settingsPath || !hostArg || !launcherArg) {
  console.error("usage: node add-prompt-hook.mjs <settings.json> <host> <launcher.mjs> [node]");
  process.exit(2);
}
const host = String(hostArg).toLowerCase();
const nodeExe = nodeArg || "node";
// 1.4.8 整改（宿主实测）：Codex 按空白拆分直接执行，不能加引号；WorkBuddy 经 bash 执行，必须加引号并用正斜杠。
const posix = (p) => String(p).replace(/\\/g, "/");
const command = host === "workbuddy"
  ? `"${posix(nodeExe)}" "${posix(launcherArg)}" --host ${host} --auto-embed`
  : `${nodeExe} ${launcherArg} --host ${host} --auto-embed`;

let cfg = {};
if (existsSync(settingsPath)) {
  const raw = readFileSync(settingsPath, "utf8");
  if (raw.trim()) cfg = JSON.parse(raw);
  copyFileSync(settingsPath, settingsPath + ".bak-agent-memory");
}
if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) cfg = {};
if (!cfg.hooks || typeof cfg.hooks !== "object") cfg.hooks = {};
const groups = Array.isArray(cfg.hooks.UserPromptSubmit) ? cfg.hooks.UserPromptSubmit : [];
let replaced = false;
for (const group of groups) {
  if (!group || typeof group !== "object" || !Array.isArray(group.hooks)) continue;
  for (const hook of group.hooks) {
    if (!hook || typeof hook !== "object" || typeof hook.command !== "string") continue;
    if (hook.command.includes("hook-launcher.mjs") || hook.command.includes("hook-bridge.mjs")) {
      hook.command = command;
      hook.timeout = 60;
      replaced = true;
    }
  }
}
if (!replaced) {
  groups.push({ matcher: "*", hooks: [{ type: "command", command, timeout: 60 }] });
}
cfg.hooks.UserPromptSubmit = groups;
writeFileSync(settingsPath, JSON.stringify(cfg, null, 2), "utf8");
console.log(`${replaced ? "updated" : "added"} ${host} -> ${settingsPath}`);
