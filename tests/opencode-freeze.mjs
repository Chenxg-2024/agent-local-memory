// 1.4.8 长上下文冻结参数与判定（直接导入插件 TS，Node 24 原生类型剥离）。
import { __olmTestHooks } from "../local-memory.ts";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};
const { applyOptionDefaults, shouldFreezeForLongContext, renderRules, systemTextWithoutBlocks } = __olmTestHooks;

const d = applyOptionDefaults({});
check("默认 freezeAfterTokens=64000", d.freezeAfterTokens === 64000, String(d.freezeAfterTokens));
check("下限 0（0=关闭）", applyOptionDefaults({ freezeAfterTokens: -5 }).freezeAfterTokens === 0, String(applyOptionDefaults({ freezeAfterTokens: -5 }).freezeAfterTokens));
check("上限 196608", applyOptionDefaults({ freezeAfterTokens: 999999 }).freezeAfterTokens === 196608, String(applyOptionDefaults({ freezeAfterTokens: 999999 }).freezeAfterTokens));
check("低于阈值不冻结", shouldFreezeForLongContext(d, 63000, true) === false);
check("等于阈值即冻结（已有基线）", shouldFreezeForLongContext(d, 64000, true) === true);
check("首次注入不冻结（无基线）", shouldFreezeForLongContext(d, 100000, false) === false);
check("阈值 0 = 关闭", shouldFreezeForLongContext(applyOptionDefaults({ freezeAfterTokens: 0 }), 200000, true) === false);

const rendered = renderRules(
  [
    { title: "重复纪律 A", text: "必须使用中文思考" },
    { title: "重复纪律 B", text: "必须使用中文思考" },
  ],
  { rulesBudget: 600 },
);
check("renderRules 整行去重（同一纪律只保留一次）", (rendered.match(/必须使用中文思考/g) || []).length === 1, rendered);
const stripped = systemTextWithoutBlocks("HOST-SYSTEM\n[agent-memory-p0-rules]\n铁律\n[agent-memory-context]\n历史");
check("systemTextWithoutBlocks 只留宿主部分", stripped === "HOST-SYSTEM", JSON.stringify(stripped));

console.log(fail ? "OPENCODE FREEZE FAIL(" + fail + ")" : "OPENCODE FREEZE OK");
process.exit(fail ? 1 : 0);
