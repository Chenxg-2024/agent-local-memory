#!/usr/bin/env node
// 1.5.4：Codex/WorkBuddy PreToolUse 写前治理 gate。
// 输入：宿主 PreToolUse JSON（stdin 或 --input <file>）。
// 规则：只校验治理三件套的“全量写入内容”；edit 片段/命令/未初始化目录放行，事后 check 兜底。
import { readFileSync } from "node:fs";
import { evaluateGovernanceWrite } from "./governance-write-check.mjs";

function readStdin() {
  try {
    const idx = process.argv.indexOf("--input");
    if (idx >= 0 && process.argv[idx + 1]) return readFileSync(process.argv[idx + 1], "utf8");
    return readFileSync(0, "utf8");
  } catch {
    return "";
  }
}

function deny(reason) {
  const payload = {
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: reason,
    },
  };
  process.stdout.write(JSON.stringify(payload) + "\n");
  process.stderr.write(reason + "\n");
}

function main() {
  let event = {};
  try {
    event = JSON.parse(readStdin() || "{}");
  } catch {
    process.stdout.write("{}\n");
    return;
  }
  const ti = event.tool_input || event.input || {};
  const result = evaluateGovernanceWrite({
    path: ti.path || ti.file_path || ti.filePath || ti.file || "",
    content: ti.content ?? ti.new_string ?? ti.newString ?? "",
    cwd: event.cwd || process.cwd(),
  });
  if (result.allow) {
    process.stdout.write("{}\n");
    return;
  }
  deny("治理写入被拒绝（" + (result.kind || "governance") + "）：" + result.reason);
}

main();
