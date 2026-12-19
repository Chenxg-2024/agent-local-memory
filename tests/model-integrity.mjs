// 模型完整性：sha256 通过/失败/无 manifest 兼容
import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { verifyModelIntegrity } from "../engine/memory-engine.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const dir = mkdtempSync(join(tmpdir(), "am-model-"));
mkdirSync(join(dir, "onnx"), { recursive: true });
writeFileSync(join(dir, "config.json"), '{"dim":512}', "utf8");
writeFileSync(join(dir, "wordpiece.json"), '{"model":{"vocab":{}}}', "utf8");
writeFileSync(join(dir, "onnx", "model_quantized.onnx"), "fake-onnx", "utf8");
const { readFileSync } = await import("node:fs");
const line = (rel) => `${createHash("sha256").update(readFileSync(join(dir, rel))).digest("hex")}  ${rel}`;
writeFileSync(join(dir, "manifest.sha256"), [line("config.json"), line("wordpiece.json"), line("onnx/model_quantized.onnx")].join("\n"), "utf8");

const ok = verifyModelIntegrity(dir);
check("正确 manifest 通过", ok.ok === true && ok.skipped === false, JSON.stringify(ok));

writeFileSync(join(dir, "config.json"), '{"dim":999}', "utf8");
const bad = verifyModelIntegrity(dir);
check("篡改文件被拒", bad.ok === false && /config\.json/.test(bad.reason), JSON.stringify(bad));

const noManifest = mkdtempSync(join(tmpdir(), "am-model2-"));
writeFileSync(join(noManifest, "config.json"), "{}", "utf8");
const skipped = verifyModelIntegrity(noManifest);
check("无 manifest 向后兼容（skipped）", skipped.ok === true && skipped.skipped === true, JSON.stringify(skipped));

console.log(fail === 0 ? "\nMODEL INTEGRITY OK" : "\nMODEL INTEGRITY FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);