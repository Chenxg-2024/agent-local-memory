#!/usr/bin/env node
// 1.4.7 稳定 hook 启动器：宿主配置只指向本文件，不指向包目录。
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

function failOpen() {
  try {
    process.stdout.write('{"continue":true}\n');
  } catch {}
  process.exit(0);
}

function readPointer(file) {
  try {
    const raw = readFileSync(file, "utf8");
    if (!raw.trim()) return "";
    const j = JSON.parse(raw);
    if (j && typeof j === "object") return String(j.path || j.runtime || "");
    return String(j || "");
  } catch {
    return "";
  }
}

const home = homedir();
const candidates = [
  join(home, ".agent-memory", "runtime.json"),
  join(home, ".config", "agent-local-memory", "runtime.json"),
];
let root = "";
for (const file of candidates) {
  root = readPointer(file);
  if (root) break;
}
if (!root) failOpen();

const bridge = join(root, "engine", "hook-bridge.mjs");
if (!existsSync(bridge)) failOpen();

try {
  await import(pathToFileURL(bridge).href);
} catch {
  failOpen();
}
