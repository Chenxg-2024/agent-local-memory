// 按 agent 的参数覆盖：全局 < agent；--clear 只清本 agent。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";

const projectDir = mkdtempSync(join(tmpdir(), "am-agentcfg-project-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-agentcfg-data-"));
const m = openMemory({ projectDir, dataDir });

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

await m.config({ apply: { contextBudget: 1500, contextMaxItems: 2 } });
await m.config({ agent: "pi", apply: { contextBudget: 1000, contextMaxItems: 1 } });
await m.config({ agent: "codex", apply: { contextBudget: 1200 } });

const globalCfg = await m.config({});
const piCfg = await m.config({ agent: "pi" });
const codexCfg = await m.config({ agent: "codex" });
const opencodeCfg = await m.config({ agent: "opencode" });

check("全局参数生效", globalCfg.params.contextBudget === 1500 && globalCfg.params.contextMaxItems === 2);
check("pi 覆盖生效", piCfg.params.contextBudget === 1000 && piCfg.params.contextMaxItems === 1);
check("codex 只覆盖 budget", codexCfg.params.contextBudget === 1200 && codexCfg.params.contextMaxItems === 2);
check("未覆盖 agent 继承全局", opencodeCfg.params.contextBudget === 1500 && opencodeCfg.params.contextMaxItems === 2);
check("agents 明细存在", !!piCfg.agents.pi && !!piCfg.agents.codex);

await m.config({ agent: "pi", clear: true });
const piAfter = await m.config({ agent: "pi" });
const globalAfter = await m.config({});
check("清 pi 后回退全局", piAfter.params.contextBudget === 1500 && piAfter.params.contextMaxItems === 2);
check("清 pi 不影响全局", globalAfter.params.contextBudget === 1500 && !!globalAfter.agents.codex);

await m.config({ clear: true });
const cleared = await m.config({ agent: "codex" });
check("全局 clear 清空所有", cleared.params.contextBudget === 1500 && !cleared.agents.codex);

if (fail) {
  console.error("AGENT CONFIG FAILED: " + fail);
  process.exit(1);
}
console.log("AGENT CONFIG OK");
