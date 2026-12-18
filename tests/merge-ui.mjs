// 1.4.7 合并蒸馏入口：GUI 勾选、CLI 命令、服务端端点
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "gui/app.js"), "utf8");
const gui = readFileSync(join(root, "engine/gui-server.mjs"), "utf8");
const cli = readFileSync(join(root, "engine/cli.mjs"), "utf8");

let fail = 0;
const check = (name, ok, detail) => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail === undefined ? "" : "  :: " + detail));
  if (!ok) fail++;
};

check("GUI 批量操作含自动合并", /value="merge">合并蒸馏/.test(app), "");
check("GUI 合并弹窗是自动确认，无手动编辑字段", /自动合并蒸馏/.test(app) && !/mgTitle|mgText|mgScope|mgPriority|mgKind|mgTags/.test(app), "");
check("GUI 合并请求只传 ids", /api\/memories\/merge[\s\S]*?JSON\.stringify\(\{ ids \}\)/.test(app), "");
check("服务端有合并端点", /p === "\/api\/memories\/merge"/.test(gui) && /mergeRecords/.test(gui), "");
check("CLI 有自动 merge 命令", /cmd === "merge"/.test(cli), "");
check("CLI 有 merge-similar 命令", /cmd === "merge-similar"/.test(cli), "");
check("CLI 帮助不再要求手填正文", /memory merge <id1> <id2>/.test(cli) && !/memory merge .*--text/.test(cli), "");

console.log(fail === 0 ? "\nMERGE UI OK" : "\nMERGE UI FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
