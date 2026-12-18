// bundle 限额：版本、单条长度、正常导出/读取
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportBundle, readBundle } from "../engine/bundle.mjs";
import { runTar } from "../engine/tar.mjs";

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

function makeBundle(manifest, records) {
  const dir = mkdtempSync(join(tmpdir(), "am-bundle-"));
  writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest), "utf8");
  writeFileSync(join(dir, "records.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
  const out = join(dir, "b.zip");
  runTar(["-a", "-c", "-f", out, "-C", dir, "manifest.json", "records.jsonl"]);
  return out;
}

const good = makeBundle({ name: "x", version: 2 }, [{ text: "hello", kind: "note" }]);
const read = readBundle(good);
check("正常 bundle 可读", read.records.length === 1 && read.records[0].text === "hello", JSON.stringify(read.manifest));

const future = makeBundle({ name: "x", version: 99 }, [{ text: "hello" }]);
let e1 = null;
try {
  readBundle(future);
} catch (err) {
  e1 = err;
}
check("版本过新被拒", !!e1 && /版本过新/.test(e1.message), e1 && e1.message);

const long = makeBundle({ name: "x", version: 2 }, [{ text: "a".repeat(100001) }]);
let e2 = null;
try {
  readBundle(long);
} catch (err) {
  e2 = err;
}
check("单条过长被拒", !!e2 && /过长/.test(e2.message), e2 && e2.message);

const mem = {
  projectDir: "x",
  pid: "p",
  dumpAll: async () => [{ text: "a" }],
};
const out = join(mkdtempSync(join(tmpdir(), "am-bundle-out-")), "ok.zip");
const exp = exportBundle(mem, out, [{ text: "b" }]);
check("导出正常", exp.records === 1 && readBundle(out).records[0].text === "b", out);

console.log(fail === 0 ? "\nBUNDLE LIMITS OK" : "\nBUNDLE LIMITS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);