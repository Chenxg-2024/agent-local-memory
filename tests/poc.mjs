// 全链路 POC：加载 int8 模型 → 中文分词 → 推理 → 余弦区分度
// 运行：在插件目录执行  node tests\poc.mjs
// 前置：models\bge-small-zh-v1.5\ 下有 config.json / wordpiece.json / onnx\model_quantized.onnx，
//       且已安装 onnxruntime-node（见 SKILL.md 附录 A）。
import { __olmTestHooks as h } from "../local-memory.ts";

const rss0 = process.memoryUsage().rss / 1048576;
const t0 = Date.now();
const s = await h.loadVecRuntime();
console.log("runtime:", s ? "OK" : "FAIL", "| 加载耗时:", Date.now() - t0, "ms");
if (!s) process.exit(1);

const t1 = Date.now();
const v1 = await h.embedText("存储前缀 mem2 改成什么了？这是关于插件存储的讨论");
console.log("首次嵌入:", Date.now() - t1, "ms | dim:", v1 && v1.length);

const t2 = Date.now();
const v2 = await h.embedText("插件的存储前缀如何修改");
const v3 = await h.embedText("今晚想吃火锅还是烧烤");
console.log("后续单条:", Date.now() - t2, "ms");
console.log("cos(相关问题):", h.cosine(v1, v2).toFixed(4));
console.log("cos(无关话题):", h.cosine(v1, v3).toFixed(4));
const rss1 = process.memoryUsage().rss / 1048576;
console.log("RSS:", rss0.toFixed(0), "MB ->", rss1.toFixed(0), "MB (+" + (rss1 - rss0).toFixed(0) + "MB)");
