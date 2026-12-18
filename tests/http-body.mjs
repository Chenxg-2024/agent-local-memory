// collectBody 单元测试：多字节 UTF-8 字符跨 chunk 不被拆坏；超限抛错；截断模式保留有效字符。
import { Readable } from "node:stream";
import { collectBody, collectBodyCapped } from "../engine/http-body.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

// 前缀 8 字节，保证多种 chunk 边界落在 3 字节汉字中间
const text = "J".repeat(8) + "汉".repeat(30000) + "尾部ZEBRA-8848";
const bytes = Buffer.from(text, "utf8");
const cuts = [16384, 16385, 32768, 65536, 65537, 90000];
for (const cut of cuts) {
  const chunks = [];
  for (let i = 0; i < bytes.length; i += cut) chunks.push(bytes.subarray(i, i + cut));
  const got = await collectBody(Readable.from(chunks), 5 * 1024 * 1024);
  check(
    "UTF-8 跨块完整（cut=" + cut + "）",
    got === text && !got.includes("\uFFFD"),
    "len=" + got.length + " chunks=" + chunks.length,
  );
}

const large = Readable.from([bytes.subarray(0, 100), bytes.subarray(100)]);
let tooLarge = false;
try {
  await collectBody(large, 50);
} catch (err) {
  tooLarge = err && err.code === "BODY_TOO_LARGE";
}
check("超限抛 BODY_TOO_LARGE", tooLarge);

const capped = await collectBodyCapped(Readable.from([bytes.subarray(0, 100), bytes.subarray(100)]), 1000);
check(
  "collectBodyCapped 截断且无尾部替换符",
  capped.length > 0 && capped.length <= 1000 && !capped.includes("\uFFFD"),
  "len=" + capped.length,
);

console.log(fail === 0 ? "\nHTTP BODY OK" : "\nHTTP BODY FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
