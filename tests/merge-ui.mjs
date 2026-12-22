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

const engine = readFileSync(join(root, "engine/memory-engine.mjs"), "utf8");
check("GUI 批量操作含合并蒸馏", /value="merge">合并蒸馏/.test(app), "");
check("GUI 合并弹窗有只读合并预览且无手动编辑字段", /合并蒸馏预览/.test(app) && /mgPreviewText/.test(app) && /合并后标题/.test(app) && /合并后正文/.test(app) && /将删除的旧记录/.test(app) && /refs 指回旧记录/.test(app) && /确认合并并删除旧记录/.test(app) && !/mgTitle|mgText|mgScope|mgPriority|mgKind|mgTags/.test(app), "");
check("GUI 合并先 dryRun 预览、确认后只传 ids", /JSON\.stringify\(\{ ids, dryRun: true \}\)/.test(app) && /api\/memories\/merge[\s\S]*?JSON\.stringify\(\{ ids \}\)/.test(app), "");
check("服务端有合并端点且支持 dryRun 预览", /p === "\/api\/memories\/merge"/.test(gui) && /mergeRecords/.test(gui) && /dryRun: b\.dryRun === true/.test(gui), "");
check("合并 dryRun 返回预览 sources/record", /sources = records\.map/.test(engine) && /dryRun === true/.test(engine) && /record: merged/.test(engine) && /sources/.test(engine), "");
check("CLI 有自动 merge 命令", /cmd === "merge"/.test(cli), "");
check("CLI 有 merge-similar 命令", /cmd === "merge-similar"/.test(cli), "");
check("CLI 帮助不再要求手填正文", /memory merge <id1> <id2>/.test(cli) && !/memory merge .*--text/.test(cli), "");

console.log(fail === 0 ? "\nMERGE UI OK" : "\nMERGE UI FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
