// 1.5.0：把 1.4.8 progress 归档到 history/，重建 V7 progress 基线。
// 历史 pass 不代填；新表只记录 1.5.0 任务与已验证证据。
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { renderProgressTemplate, validateProgress } from "../engine/progress-format.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const src = join(W, "progress.md");
const histDir = join(W, "history");
const hist = join(histDir, "progress-1.4.8-20261207.md");
mkdirSync(histDir, { recursive: true });
if (existsSync(src) && !existsSync(hist)) writeFileSync(hist, readFileSync(src, "utf8"), "utf8");

const cols = (cells) => "| " + cells.join(" | ") + " |";
const rows = [
  cols(["P0 2400 token 预算", "P0 块 ≤2400 tokens；超限不静默截断；p0-check 失败", "✔", "✔", "✔", "", "", "", "", "", "", "", "tests/p0-budget 11/11；真实库 p0-check 432/2400 tokens", "2026-12-07", ""]),
  cols(["记忆写入闸门", "三问全绿 + 单条 2400 + 禁止进度/资产路径/标签", "✔", "✔", "✔", "", "", "", "", "", "", "", "tests/memory-gate 34/34；memory 工具 add 已接入", "2026-12-07", ""]),
  cols(["progress 格式校验", "V7 标题/15 列/五维/复核/统计/detail", "✔", "✔", "✔", "", "", "", "", "", "", "", "tests/progress-format 42/42；tools/check-progress-1.5", "2026-12-07", ""]),
  cols(["资产台账校验", "12 列/五值/变更记录/唯一性/删除标记", "✔", "✔", "✔", "", "", "", "", "", "", "", "tests/asset-ledger 54/54；docs/资产台账.md 待全量基线", "2026-12-07", ""]),
  cols(["目录规范与 AGENTS.md", "根只 AGENTS.md/progress.md + 六目录", "✔", "✔", "✔", "", "", "", "", "", "", "", "tests/project-layout 6/6；根 AGENTS.md 已建；仓库迁移未执行", "2026-12-07", ""]),
  cols(["巡检默认关闭", "无默认模型；无模型不调用网络；手动命令/GUI", "✔", "✔", "✔", "", "", "", "", "", "", "", "tests/patrol 8/8；memory patrol CLI 已接；GUI/API 适配器待接", "2026-12-07", ""]),
  cols(["UPGRADE-SPEC U-33/U-34", "巡检选型/开关 + 1.5.0 治理一致性入规范", "✔", "✔", "✔", "", "", "", "", "", "", "", "UPGRADE-SPEC 已新增 U-33/U-34", "2026-12-07", ""]),
  cols(["1.5.0 版本与交付包", "六处版本/构建串/文档/包/安装器", "", "", "", "", "", "", "", "", "", "", "未开始；不得在迁移完成前升版本", "", ""]),
  cols(["源码包迁移 programfiles", "根只两文件；源码包进 programfiles/agent-memory-cross", "", "", "", "", "", "", "", "", "", "", "未开始；需适配 install/repack/tests 路径", "", ""]),
  cols(["全量验证与交付", "change-gate --full/包内/一致性/六宿主截断矩阵", "", "", "", "", "", "", "", "", "", "", "待版本与迁移完成后执行", "", ""]),
];

const base = renderProgressTemplate("agent-memory 1.5.0");
const withRows = base.replace(
  "## 统计\n- 任务总数：0\n- 当前 pass：0\n- 返工中：0\n- 阻塞：0\n",
  rows.join("\n") + "\n\n## 统计\n- 任务总数：" + rows.length + "\n- 当前 pass：0\n- 返工中：0\n- 阻塞：0\n",
);
writeFileSync(src, withRows, "utf8");
const v = validateProgress(withRows);
console.log(v.ok ? "PROGRESS MIGRATED OK" : "PROGRESS MIGRATED FAIL");
for (const e of v.errors) console.log("FAIL  " + e);
process.exit(v.ok ? 0 : 1);
