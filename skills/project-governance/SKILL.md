---
name: project-governance
description: 项目治理入口：项目新增、资产变更、根目录整理、规范调整、交付前检查时，按六目录归位并生成/更新 AGENTS.md、progress.md、docs/资产台账.md，运行 memory governance check（覆盖率 missing=0、ghost=0）；未通过不得写 pass、不得称完成。适用于 OpenCode/WorkBuddy/Codex/Pi。
version: 1.5.14
priority: 2
category: "项目治理"
---

# project-governance 使用规范

## 开工许可闸门（先理解与方案 → 提疑问 → 再问是否动手）

> 与 AGENTS.md「## 开工许可闸门」及全局 P0「任务与方案」同口径；初始化/升级项目必须生成该章节。

- **提请拍板前置**：向用户提请选择/批准/定范围/接受风险前，必须先加载 `decision-briefing-seven-elements` 并输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁止只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再变成拍板阻塞。
- 任何新建/修改/删除文件或代码、改配置、安装/卸载、打包等有副作用操作前（含运行测试/构建/格式化/安装依赖/远端推送/外部 API/消息邮件；纯只读命令除外），按序：① 先复述理解并给出方案/选项（把方案/评审/进度写入本项目 docs/、progress.md 不算动手）；② 提出 P0 阻塞与 A 类（关键决策/范围类）疑问；③ 无疑问后明确问“是否开始动手”，收到明确许可才执行。
- 许可判定三条：许可只针对该问的回答或用户本人主动明确开工指令；需求描述/祈使句（“把 X 改成 Y 并打包”）只算需求；否定/条件/转述指向动手本身或外部能力/外部事件不算，指向“不要再问/自身无疑问直接开始”算；看语气/对象/说话人，不按关键词；对闸门问题的肯定回答（好/可以/行/OK/开始）算许可，同一词在其他语境不算；主动开工指令若指向已呈现/已落盘方案视为步骤 3 完成，否则仍须先复述方案并一次确认。
- 不算许可：“你明白我的意思了吗 / 你是否能够更改和理解 / 你看看这个源码 / 能否修改”等探讨或确认问句；只陈述要求但无明确开工指令的话。此时只做理解、方案与提问，不得改文件、打包、安装或执行有副作用操作。只读分析不算动手但不得顺带修改。
- 许可绑定刚复述的方案范围；实质变化（新增安装/打包/删除、影响其他项目、远端操作）须重新询问；任务一次做完仅指在已许可范围内完成。
- **已锁定自动行为清单（仅限以下，清单外不得引用/扩大解释）**：清理、trash、P0 写入（须先走写入三问）、对话结论自动捕获、progress/台账登记。以上视为已通过本闸门，不再就“是否动手”逐次询问；P0/持久记忆写入仍须按“记忆边界·写入三问”逐条回答三问后执行，本闸门不豁免记忆写入三问。
- 初始化/升级流程：`governance init`/`upgrade` 须生成/追加 `## 开工许可闸门` 章节并检查存在；缺失时 `governance check` 给 warning。`upgrade` 对已存在但正文不同的闸门章节保留原样并 warning（不重复插入、不覆盖自定义）。

## 何时必须使用

- 新项目初始化。
- 资产新增、修改、移动、改名、删除。
- 根目录整理、六目录归位。
- `progress.md` 或 `docs/资产台账.md` 补登。
- 规范、模板、流程变更。
- 交付前治理检查。

只要命中以上任一条，必须先加载本 skill，再动文件；不得先写后补。

## 文档/运行时/安装包一致性（P0）

- 代码、运行时、安装包、配置、命令行/MCP 工具任一变化，**同一轮**必须更新受影响的 `README.md`、`SKILL.md`、`BLUEPRINT.md`、`DESIGN.md`/`MCP-SETUP.md`、`CHANGELOG.md`、版本清单。
- 旧版本文档必须移入 `history/`，或在标题/首 20 行标 `[历史归档]`（frontmatter `status: archived` 亦可）；不得与现行文档混放。
- 交付前必须运行 `memory governance consistency --project <root>`；未通过不得写 pass、不得交付。
- “代码改完、文档没跟上”视为任务未完成，不是后续优化；不得用“后续补文档”收尾。

## 三件套

| 文件 | 作用 | 必须包含 |
|---|---|---|
| `AGENTS.md` | 唯一治理入口 | 版本行、必读顺序、四条 P0、项目边界、六目录、禁止 |
| `progress.md` | 唯一进度事实源 | 15 列表头、五维、标题版本号、基线 7 字段、证据格式 |
| `docs/资产台账.md` | 唯一资产登记与变更追溯 | 12 列表头、有效性五值、变更记录 7 列、临时件删行、7 天归档、分片查询 |

## 六目录

| 目录 | 唯一角色 / 放什么 |
|---|---|
| `docs/` | 治理与评审留痕：约束/规范/模板、资产台账、progress-detail、评审/验收记录（docs/reviews）、治理过程日志、治理机制设计文档 |
| `output/` | 我方工作成果与交付件：方案、规格书、报告/底稿、技术文件、定稿响应文件、述标 PPT/讲稿、技术问答、URS 对照、demo 原型/压缩包、经验总结、随包说明；`output` 不等于可公开（敏感成果标「内部/禁外发」） |
| `programfiles/` | 甲方/外部原始输入与基础材料：采购文件/URS/标前澄清、参考资料/竞对/公司介绍、原始数据、历史案例及扫描件、原始截图/素材、第三方源码包/运行时；独立子项目默认挂载 `programfiles/<子项目>/` |
| `scripts/` | 生成/处理/检查工具脚本 |
| `history/` | 旧版本归档、旧文档、旧包、台账归档 |
| `trash/` | 无用/待删/已否决资产（3/7 天自动清理） |

- **判定顺序**：治理/评审留痕→`docs/`；甲方/外部原始输入→`programfiles/`；我方成果/交付件→`output/`；工具→`scripts/`；旧版/废弃→`history/`/`trash/`；判不了停下问人。**禁止按扩展名猜**（`.md` 不必然是 docs，`.pptx/.docx` 不必然是 output）。
- `classify` 语义：角色优先序 治理>输入>交付>工具；不对/歧义（如 `XX采购项目-响应文件`）返回 `target:null`/`needsHuman:true` 停下问人；`history/`、`trash/` 返回 `role:archive` 不判错放；`--strict` 下 `mismatch:true` 退出码 4。

根目录只允许 `AGENTS.md`、`progress.md` 两个文件与上述六目录；`.git`、`.gitignore`、`governance.json` 视为基础设施（`governance.json` v2：`roots` 含 `output`、`bundles` 仅 `history/trash`、`configVersion:2`；旧 v1 回落旧默认不变）。

代码项目（npm/pip 等）可在 `governance.json` 的 `rootFiles` 追加根文件（如 `package.json`、`README.md`、`install.ps1`）：只允许纯文件名、最多 20 项、默认两文件始终保留；`init --root-files a,b,c` 可直接写入。追加的根文件纳入覆盖率，必须登记台账。

### 父子项目（各管各）

- 独立根 = `AGENTS.md` + `progress.md` + `docs/资产台账.md` 三件套齐全；**只建 `AGENTS.md` 会只算 warning，另有 `progress.md`/台账之一缺项 → error“疑似子项目三件套不全”**；完整子根未登记指针 → warning（父 check ok 仍真）；显式 bundle 行覆盖子树内 AGENTS.md 不参与子项目识别。
- 子项目默认位置 `programfiles/<slug>/`；父根只登记一行“子项目指针”（类型=子项目指针、位置=`programfiles/<slug>/AGENTS.md`、备注含名称/版本/三件套齐全），不登记、不扫描子项目内部文件；只识别直属子项目（嵌套由最近独立根治理）。
- 子根自己管自己；不读/不改父项目或其他项目治理文件；跨项目操作先问用户。`governance init --project <父根> --subproject <slug> --name <显示名>` 创建子根三件套/六目录/新配置并在父台账登记指针；目标已存在（独立根/普通目录/空目录）一律 `exists:` 拒绝；可用 `--json` 查看 `evidence.pointerSeq/pointerPath/childRoot`。`init --subproject` 不迁移父根旧配置（父根覆盖率 v2 需另行 `upgrade --apply`）。

## 命令

> `{GOVERNANCE}` 是安装器注入的稳定入口绝对路径（内部解析 `runtime.json` 并调 `engine/cli.mjs`）；未安装运行时则退出码 2。找不到入口时先用 `memory`，再提示安装。**只复制 SKILL.md 不构成可执行复用**：独立复用需要“运行时 + `bin/governance.mjs`”。

```text
{GOVERNANCE} init       --project <dir> --name <name> [--version 1.5.13] [--root-files a,b,c] [--json]
{GOVERNANCE} init       --project <父根> --subproject <slug> [--name <显示名>] [--version 1.5.13] [--root-files a,b,c] [--json]
{GOVERNANCE} sync       --project <dir> --change <manifest.json> [--json]
{GOVERNANCE} check      --project <dir> [--no-coverage] [--verbose] [--json]
{GOVERNANCE} classify   --path <path> [--project <dir>] [--strict] [--json]
{GOVERNANCE} upgrade    --project <dir> [--apply] [--migrate-config] [--json]
memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive ...
memory rollback         --list | --to <runtime-*>
python -X utf8 tools/doc/ledger_query.py --project <dir> --list
python -X utf8 tools/doc/ledger_query.py --project <dir> --query <关键词>
python -X utf8 tools/doc/ledger_query.py --project <dir> --anchor "#脚本"
```

## 执行步骤

1. 识别项目根、变更类型、目标路径；读根 `governance.json` 确认 `roots`/`skip`/`bundles`/`rootFiles`。独立根=三件套齐全；父根只登记子项目指针，不扫描/登记子项目内部文件；子根不读/不改父根。
2. **冻结文件清单**：变更前先列当前文件系统清单（新项目=现有全部文件；旧项目整顿=存量文件），以文件系统为准，不靠记忆。
3. 运行 `{GOVERNANCE} classify --path <path>`，确认六目录归位；`target` 为空时停止，列候选让人工决定。
4. 运行 `{GOVERNANCE} init`（新项目；代码项目加 `--root-files package.json,README.md,...`）或 `init --adopt`（旧项目存量接入，自动盘点并登记）或 `sync`（变更 manifest）；不覆盖已有三件套。旧项目四条 P0 过时用 `{GOVERNANCE} upgrade`（默认 dry-run）。
5. 检查 `AGENTS.md`：版本号、四条 P0、六目录、禁止项齐全。
6. 检查 `progress.md`：15 列表头、标题版本号、基线 7 字段；生成器只写待复核行，不代填 `pass`。
7. 检查 `docs/资产台账.md`：12 列、有效性五值、同资产一条、移动/改名更新原行、普通删除保留原行、临时件清理删行并登记审计。
8. **逐文件登记**：把第 2 步清单与台账“位置”列做差集；第三方/生成物/归档可按 bundle，但 bundle 必须写明覆盖范围。新增文件当轮登记，删除文件保留原行改有效性。
9. 运行 `{GOVERNANCE} check --project <dir>`：必须 `missing=0`、`ghost=0`；失败立即停止，不覆盖、不删除、不交卷。补台账阶段可用 `--no-coverage` 只查格式，交付前必须去掉该参数跑完整 check。
10. 成功：把命令、输出、哈希写入 `progress.md` 证据列；同步更新台账与文档；`memory ledger json` 重新生成 `docs/资产台账.json`（生成物，不手改）。

## 禁止

- 不根据文件名猜目录；无法判定就停下问人。
- 不自动标 `pass`；`pass` 必须独立会话复核。
- 不删除历史资产；普通删除保留原行并改有效性。
- 不把“已更新/已同步/全绿”当证据。
- 不在根目录新增文件。
- 不跳过 `governance check`。
- 父项目不扫描、不登记子项目内部文件；子项目不向上吸附父根。
- 不把进度、待拍板、资产路径、临时状态写入记忆。

## 验收

```text
{GOVERNANCE} check --project <dir> --json
node tests/governance.mjs
node tests/governance-rootfiles.mjs
node tests/governance-isolation.mjs
node tests/governance-gate.mjs
node tests/ledger.mjs
node tests/plan-selfcheck.mjs
```

通过判据：`check` 返回 `ok=true`、`errors=[]`；`tests/governance.mjs` 输出 `GOVERNANCE OK`；`tests/plan-selfcheck.mjs` 结构断言全过。

## 失败处理

- `exists:`：已有三件套，改用 `sync`，不得覆盖。
- `根目录出现未归位项`：先 `classify` 归位，再 `check`。
- `台账找不到资产`：停止，人工核对名称/位置，不静默新增重复行。
- `P0 条款缺失`：从 `docs/BLUEPRINT.md` 0A.2 复制四条原文，不得改写。
- 任何失败都记 `FAIL`/`BLOCKED`，不写 `pass`。
