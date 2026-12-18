import { existsSync as __pubExists } from "node:fs";
if (!__pubExists(new URL("../models/bge-small-zh-v1.5/onnx/model_quantized.onnx", import.meta.url))) {
  console.log("SKIP recall-accuracy-synth 需要可选向量模型 models/bge-small-zh-v1.5（公开源码仓不含模型）");
  process.exit(77);
}
// 召回准确率评测（合成库，按模型参数化）：
// 用法：node tests/recall-accuracy-synth.mjs [deepseek|qwen]
// 注入候选直接调用插件的 filterRecallCandidates（与线上路径同一份逻辑）。
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMemory } from "../engine/memory-engine.mjs";
import { __olmTestHooks as h } from "../local-memory.ts";

const MODEL = process.argv[2] === "qwen" ? "qwen3.8-flash-next-iq3_s" : "deepseek-v4.1-flash";
const projectDir = mkdtempSync(join(tmpdir(), "am-ra2-p-"));
const dataDir = mkdtempSync(join(tmpdir(), "am-ra2-d-"));
const mem = openMemory({ projectDir, dataDir, detectRoot: false });

const TOPICS = [
  "发布端口", "构建工具", "值班时段", "数据库连接池", "日志保留天数", "灰度比例", "回滚步骤",
  "接口超时", "缓存过期", "限流阈值", "监控告警", "备份策略", "权限模型", "部署目录",
  "环境变量", "证书轮换", "密钥管理", "镜像仓库", "CI 流水线", "测试覆盖率",
  "代码评审", "分支策略", "版本号规则", "发布窗口", "故障分级", "应急联系人", "容量规划",
  "数据库索引", "分页大小", "重试次数", "熔断阈值", "消息队列", "任务调度", "文件上传限制",
  "会话过期", "单点登录", "审计日志", "数据脱敏", "导出格式", "字符编码",
  "时区设置", "货币单位", "日期格式", "手机号校验", "邮箱校验", "密码策略", "验证码有效期",
  "接口签名", "防重放", "跨域配置", "静态资源路径", "CDN 刷新", "DNS 解析", "负载均衡",
  "容器规格", "健康检查", "优雅停机", "启动超时", "依赖版本",
];
const PER = 2;
const N = TOPICS.length;

for (let t = 0; t < N; t++) {
  const topic = TOPICS[t];
  for (let k = 0; k < PER; k++) {
    await mem.add({
      title: `${topic} ${k + 1}`,
      text: `${topic}：第 ${t + 1} 号主题第 ${k + 1} 条说明，固定值 V${t + 1}-${k + 1}，变更需登记。`,
      kind: "fact",
      scope: "global",
      tags: ["topic:t" + (t + 1), topic],
      source: "recall-accuracy",
    });
  }
}

let st = await mem.stats();
console.log("[recall] added records, vecIndexed=" + st.vecIndexed);
const wait0 = Date.now();
while (st.vecIndexed < N * PER && Date.now() - wait0 < 60000) {
  await new Promise((r) => setTimeout(r, 150));
  st = await mem.stats();
}
console.log("[recall] wait done, vecIndexed=" + st.vecIndexed + " elapsed=" + (Date.now() - wait0) + "ms");

const vecOk = await h.loadVecRuntime();
console.log("[recall] vecRuntime=" + vecOk);
if (!vecOk) {
  console.log("VEC 不可用");
  process.exit(2);
}

const templates = [(t) => `${t} 是什么？`, (t) => `请告诉我 ${t} 的配置`, (t) => `${t} 的值是多少`];
let hit5 = 0;
let injected = 0;
let related = 0;
const misses = [];
for (let t = 0; t < N; t++) {
  const topic = TOPICS[t];
  const q = templates[t % templates.length](topic);
  const qv = await h.embedText(q);
  const r = await mem.search(q, { limit: 5, scope: "all" });
  const scored = [];
  for (const x of r.hits || []) {
    const item = x.record;
    if (!item) continue;
    const tv = await h.embedText(String(item.text || "").slice(0, 300));
    scored.push({ record: item, cos: h.cosine(qv, tv) });
  }
  const kept = h.filterRecallCandidates(scored, q, MODEL);
  const got = kept.some((s) => (Array.isArray(s.record.tags) ? s.record.tags : []).includes("topic:t" + (t + 1)));
  injected += kept.length;
  related += kept.filter((s) => (Array.isArray(s.record.tags) ? s.record.tags : []).includes("topic:t" + (t + 1))).length;
  if (got) hit5++;
  else if (misses.length < 5) misses.push({ q, n: kept.length });
}

const negatives = [
  "今晚吃什么比较好", "明天天气怎么样", "你好，在吗", "谢谢你的帮助", "讲个笑话吧",
  "推荐一部电影", "股票明天会涨吗", "怎么做红烧肉", "附近有什么好吃的", "现在几点了",
  "帮我翻译这句话", "周末去哪里玩", "这首歌词是什么意思", "如何减肥最快", "猫为什么喜欢纸箱",
  "苹果手机怎么截屏", "北京到上海多远", "怎样提高睡眠质量", "咖啡一天喝几杯合适", "新手开车注意事项",
  "孩子不爱写作业怎么办", "怎么选空气净化器", "跑步膝盖疼怎么恢复", "哪种猫粮好", "怎么练出腹肌",
  "驾照怎么换证", "房子首付多少", "怎么和同事相处", "充电宝能带上飞机吗", "鱼缸水浑浊怎么办",
];
let falseInjects = 0;
const falseSamples = [];
for (let ni = 0; ni < negatives.length; ni++) {
  const q = negatives[ni];
  if (ni % 5 === 0) console.log("[recall] negative " + ni + "/" + negatives.length);
  if (h.isSmallTalk(q)) continue;
  const qv = await h.embedText(q);
  const r = await mem.search(q, { limit: 5, scope: "all" });
  const scored = [];
  for (const x of r.hits || []) {
    const item = x.record;
    if (!item) continue;
    const tv = await h.embedText(String(item.text || "").slice(0, 300));
    scored.push({ record: item, cos: h.cosine(qv, tv) });
  }
  const kept = h.filterRecallCandidates(scored, q, MODEL);
  if (kept.length) {
    falseInjects++;
    if (falseSamples.length < 5) falseSamples.push({ q, n: kept.length });
  }
}

const recall5 = hit5 / N;
const precision = injected ? related / injected : 1;
const negativeCorrect = (negatives.length - falseInjects) / negatives.length;
const accuracy = precision * 0.7 + recall5 * 0.2 + negativeCorrect * 0.1;
const profile = h.modelProfileOf(MODEL);

console.log("模型=" + MODEL + " cosMin=" + profile.cosMin + " 预算系数=" + profile.budgetFactor);
console.log("主题=" + N + " 记录=" + N * PER + " vec=" + st.vecIndexed);
console.log("recall@5=" + (recall5 * 100).toFixed(2) + "%");
console.log("injection precision=" + (precision * 100).toFixed(2) + "% 注入候选=" + injected);
console.log("negative correct=" + (negativeCorrect * 100).toFixed(2) + "% 误注入=" + falseInjects + "/" + negatives.length);
console.log("综合召回准确率=" + (accuracy * 100).toFixed(2) + "%  目标>=99.5%");
if (misses.length) console.log("misses=" + JSON.stringify(misses));
if (falseSamples.length) console.log("false=" + JSON.stringify(falseSamples));
// 1.4.8 整改：不在此处 flush（回归沙箱中会挂住进程）；评测结果已打印，直接退出。
process.exit(accuracy >= 0.995 ? 0 : 1);
