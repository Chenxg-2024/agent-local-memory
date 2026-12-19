// 1.4.7 召回预算模块单测：模型档位、实词提取、意图过滤、按模型预算。
import { __olmTestHooks as h } from "../local-memory.ts";

let pass = 0;
let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) {
    pass++;
    console.log("PASS  " + name);
  } else {
    fail++;
    console.log("FAIL  " + name + (detail ? "  :: " + detail : ""));
  }
};

// A. 模型档位
const qwen = h.modelProfileOf("qwen3.8-flash-next-iq3_s");
const ds = h.modelProfileOf("deepseek-v4.1-flash");
const unk = h.modelProfileOf("some-other-model");
check("A1 qwen 档：更严阈值 + 0.7 预算", qwen.cosMin === 0.5 && qwen.budgetFactor === 0.7, JSON.stringify(qwen));
check("A2 deepseek 档：标准阈值 + 1.0 预算", ds.cosMin === 0.45 && ds.budgetFactor === 1.0, JSON.stringify(ds));
check("A3 未知模型回退标准档", unk.cosMin === 0.45 && unk.budgetFactor === 1.0, JSON.stringify(unk));

// B. 实词提取（意图理解）
const p1 = h.phrasesOf("发布端口 是什么？");
const p2 = h.phrasesOf("请告诉我 构建工具 的配置");
const p3 = h.phrasesOf("驾照怎么换证");
check("B1 提取主题实词", p1.includes("发布端口"), JSON.stringify(p1));
check("B2 去掉礼貌/疑问词", p2.includes("构建工具") && !p2.includes("请告诉我"), JSON.stringify(p2));
check("B3 短查询保留实词", p3.includes("驾照") && p3.includes("换证"), JSON.stringify(p3));

// C. 意图过滤
check("C1 寒暄不注入", h.isSmallTalk("你好，在吗"));
check("C2 致谢不注入", h.isSmallTalk("谢谢你的帮助"));
check("C3 时间/闲聊不注入", h.isSmallTalk("现在几点了"));
check("C4 正常技术问题要注入", !h.isSmallTalk("发布端口是什么"));
check("C5 空/单字不注入", h.isSmallTalk("") && h.isSmallTalk("嗯"));

// D. 按模型预算
const pq = h.contextPlan(192000, "qwen3.8-flash-next-iq3_s");
const pd = h.contextPlan(192000, "deepseek-v4.1-flash");
check("D1 qwen 192k 预算=350", pq.budgetTokens === 350, String(pq.budgetTokens));
check("D2 deepseek 192k 预算=500", pd.budgetTokens === 500, String(pd.budgetTokens));
check("D3 未知模型 192k 预算=500", h.contextPlan(192000).budgetTokens === 500, String(h.contextPlan(192000).budgetTokens));

// E. 注入过滤（直接调用插件纯函数，不靠评测脚本复刻）
const cands = [
  { record: { title: "发布端口", text: "发布端口是 8080", tags: ["发布端口"] }, cos: 0.8 },
  { record: { title: "发布端口", text: "发布端口的备用端口是 8081", tags: ["发布端口"] }, cos: 0.78 },
  { record: { title: "发布窗口", text: "发布窗口每周三", tags: ["发布窗口"] }, cos: 0.6 },
];
const kept = h.filterRecallCandidates(cands, "发布端口 是什么？", "deepseek-v4.1-flash");
check("E1 同主题两条保留", kept.length === 2, JSON.stringify(kept.map((x) => x.record.text)));
check("E2 语义接近但不同主题被挡", !kept.some((x) => x.record.text.includes("发布窗口")), JSON.stringify(kept.map((x) => x.record.text)));

// F. 模型阈值差异：同一候选 deepseek 保留、qwen 过滤
const lowCands = [{ record: { title: "发布端口", text: "发布端口 备用说明", tags: [] }, cos: 0.48 }];
const dsKept = h.filterRecallCandidates(lowCands, "发布端口 是什么？", "deepseek-v4.1-flash");
const qwenKept = h.filterRecallCandidates(lowCands, "发布端口 是什么？", "qwen3.8-flash-next-iq3_s");
check("F1 deepseek 阈值保留 0.48", dsKept.length === 1, "len=" + dsKept.length);
check("F2 qwen 阈值过滤 0.48", qwenKept.length === 0, "len=" + qwenKept.length);
check("F3 无模型上下文不过滤", h.filterRecallCandidates(lowCands, "发布端口 是什么？", "").length === 1);

console.log("\n结果：" + pass + "/" + (pass + fail) + " 通过，失败 " + fail);
if (fail) process.exit(1);
