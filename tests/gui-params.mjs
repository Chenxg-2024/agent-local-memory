// 1.4.7 GUI 参数完整性：OPTION_KEYS 必须全部有 PARAM_META，且前端动态渲染
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { OPTION_KEYS } from "../engine/memory-engine.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const gui = readFileSync(join(root, "engine/gui-server.mjs"), "utf8");
const app = readFileSync(join(root, "gui/app.js"), "utf8");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

const block = (gui.match(/const PARAM_META = \{([\s\S]*?)\n\};/) || [])[1] || "";
const metaKeys = [...block.matchAll(/^\s{2}([A-Za-z][A-Za-z0-9]*):/gm)].map((m) => m[1]);
const missing = OPTION_KEYS.filter((k) => !metaKeys.includes(k));
const extra = metaKeys.filter((k) => !OPTION_KEYS.includes(k));

check("GUI 参数全部有元数据", missing.length === 0, "missing=" + missing.join(","));
check("GUI 元数据没有孤儿参数", extra.length === 0, "extra=" + extra.join(","));
check("GUI 从 /api/config/meta 动态取 keys", /metaRes\.keys/.test(app) && /keys\.map/.test(app), "");
check("GUI 参数数量一致", OPTION_KEYS.length === metaKeys.length, "OPTION_KEYS=" + OPTION_KEYS.length + " meta=" + metaKeys.length);

console.log(fail === 0 ? "\nGUI PARAMS OK" : "\nGUI PARAMS FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
