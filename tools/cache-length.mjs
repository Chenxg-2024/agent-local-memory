// 按上下文档位统计缓存命中率，并给出分档标准判定。
// 用法：node tools/cache-length.mjs [--agent all|opencode|codex|workbuddy|pi|loomy] [--limit 5000] [--json]
import { benchAgent, benchAll, formatLengthTable } from "../engine/cache-length.mjs";
import { LENGTH_STANDARD } from "../engine/length-standard.mjs";

export { benchAgent, benchAll };

if (process.argv[1] && process.argv[1].replace(/\\/g, "/").endsWith("tools/cache-length.mjs")) {
  const argv = process.argv.slice(2);
  const opt = (name, def) => {
    const i = argv.indexOf("--" + name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : def;
  };
  const agent = String(opt("agent", "all")).toLowerCase();
  const limit = Number(opt("limit", "5000"));
  const json = argv.includes("--json");
  const result = agent === "all" ? await benchAll({ limit }) : { [agent]: await benchAgent(agent, { limit }) };
  if (json) {
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
  } else {
    console.log("分档标准（P50）：" + Object.entries(LENGTH_STANDARD).map(([k, v]) => "≤" + Number(k) / 1000 + "k=" + v).join("  "));
    console.log(formatLengthTable(result));
  }
}
