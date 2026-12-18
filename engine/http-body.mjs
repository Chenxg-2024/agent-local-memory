// 消息体收集：用 TextDecoder 流式解码，天然处理跨 chunk 的多字节 UTF-8。
// 逐 chunk 转字符串再拼接会在中文长请求里把跨块字符拆成替换符，静默污染记忆正文。
export async function collectBody(stream, maxBytes = 2 * 1024 * 1024) {
  const dec = new TextDecoder("utf-8");
  let out = "";
  let size = 0;
  for await (const part of stream) {
    if (typeof part === "string") {
      size += part.length;
      if (size > maxBytes) throw tooLarge();
      out += part;
      continue;
    }
    size += part.byteLength;
    if (size > maxBytes) throw tooLarge();
    out += dec.decode(part, { stream: true });
  }
  out += dec.decode();
  return out;
}

/** 读满 maxBytes 即停（hook 输入可截断，不能因为超长而失败）。 */
export async function collectBodyCapped(stream, maxBytes = 2 * 1024 * 1024) {
  const dec = new TextDecoder("utf-8");
  let out = "";
  let size = 0;
  for await (const part of stream) {
    if (typeof part === "string") {
      const room = maxBytes - size;
      out += part.slice(0, room);
      size += Math.min(part.length, room);
      if (size >= maxBytes) break;
      continue;
    }
    const room = maxBytes - size;
    if (room <= 0) break;
    const take = part.byteLength > room ? part.subarray(0, room) : part;
    out += dec.decode(take, { stream: true });
    size += take.byteLength;
    if (size >= maxBytes) break;
  }
  out += dec.decode();
  // 截断点落在多字节字符中间时，尾部会有一个替换符；去掉它，保留正文。
  return out.replace(/\uFFFD+$/, "");
}

function tooLarge() {
  const err = new Error("body too large");
  err.code = "BODY_TOO_LARGE";
  return err;
}
