// 安装 Pi extension：UTF-8 安全替换，不经过 PowerShell 文本编码
import { readFileSync, writeFileSync } from "node:fs";

const [template, out, cli, data] = process.argv.slice(2);
let text = readFileSync(template, "utf8");
text = text.replaceAll("__AGENT_MEMORY_CLI__", cli);
text = text.replaceAll("__AGENT_MEMORY_DATA__", data || "");
writeFileSync(out, text, "utf8");
console.log("pi extension written");
