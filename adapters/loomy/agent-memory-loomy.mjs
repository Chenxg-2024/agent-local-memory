// 兼容入口：Loomy V1 适配器的实现只有一份，放在 ./plugin/agent-memory-loomy.mjs
// （安装器实际复制到运行时的就是该文件）。这里只做 re-export，避免两份实现漂移。
export { default } from "./plugin/agent-memory-loomy.mjs";
