---
name: project-file-governance
description: 项目文件与临时资产治理：根目录只放 AGENTS.md/progress.md 与六目录、资产归位登记台账、旧版本进 history、临时文件统一 tmp- 前缀放统一临时根、trash 3/7 天自动清理；在新建/移动/删除文件、写脚本/日志、整理根目录时使用。
version: 1.5.14
priority: 0
category: "项目治理"
---
# project-file-governance 使用规范

## 开工许可闸门（先理解与方案 → 提疑问 → 再问是否动手）

> 与 AGENTS.md「## 开工许可闸门」、全局 P0「任务与方案」及 `project-governance` 的锁定清单同口径；任何文件改动前先过此闸门。

- **提请拍板前置**：向用户提请选择/批准/定范围/接受风险前，必须先加载 `decision-briefing-seven-elements` 并输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁止只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再变成拍板阻塞。
- 新建/修改/删除任意文件或代码、改配置、安装/卸载、打包等有副作用操作前（含运行测试/构建/格式化/安装依赖/远端推送/外部 API/消息邮件；纯只读命令除外），按序：① 复述理解并给方案/选项（写方案/评审/进度到本项目 docs/、progress.md 不算动手）；② 提 P0 阻塞与 A 类（关键决策/范围类）疑问；③ 明确问“是否开始动手”，收到明确许可后才执行。
- 许可判定：许可只针对该问的回答或用户本人主动明确开工指令；需求描述/祈使句只算需求；否定/条件/转述指向动手本身或外部事件不算许可，指向“不要再问/自身无疑问直接开始”算；看语气/对象/说话人，不按关键词；对闸门问题的肯定回答（好/可以/行/OK/开始）算许可，同一词其他语境不算；主动开工指令指向已呈现/已落盘方案视为步骤 3 完成，否则仍先复述方案并一次确认。
- “你明白我的意思了吗 / 你是否能够更改和理解 / 你看看这个源码 / 能否修改”等问句不算许可，只做理解、方案与提问；只读分析不算动手但不得顺带修改。
- 锁定自动行为清单（仅限清理、trash、P0 写入［须先走三问］、对话结论自动捕获、progress/台账登记；清单外不得引用/扩大解释）：视为已通过本闸门，不再逐次问“是否动手”；P0/持久记忆写入仍须走记忆边界写入三问。
- 许可绑定刚复述的方案范围；实质变化（新增安装/打包/删除、影响其他项目、远端操作）须重新询问；在已许可范围内一次做完。

## 何时必须使用

- 新建、导入、移动、改名、删除任何文件或目录。
- 项目根出现散落文件、临时文件、一次性脚本、临时日志。
- 需要决定资产放 `docs/`、`history/`、`trash/`、`scripts/`、`output/`、`programfiles/` 哪个目录。
- 需要登记/更新 `docs/资产台账.md` 或清理 trash。
- 交付前检查根目录与资产覆盖率。

## 硬规则

1. **项目根只放** `AGENTS.md`、`progress.md` 与六目录（`docs/`、`history/`、`trash/`、`scripts/`、`output/`、`programfiles/`）；源码必需文件（如 `package.json`、`README.md`、`install.ps1`）按 `governance.json` 的 `rootFiles` 白名单放行。
2. **资产归位**：每个文件必须落到六目录之一，并在 `docs/资产台账.md` 登记（名称、位置、类型、时间、版本、有效性、说明、标签、备注）。
3. **旧版本进 history**：同功能只保留当前版本；旧版本、旧包、旧文档归档到 `history/`，不得留在根或源码目录。
4. **临时文件**：临时文件、一次性脚本、临时日志必须 `tmp-` 前缀，并放统一临时根 `~/.agent-memory/tmp/<agent>/`；不得散落在项目根、源码目录或系统临时目录。
5. **长期脚本/日志**：长期脚本放 `scripts/`；长期日志放 `logs/`；不得混入临时根。
6. **trash 自动清理**：项目与插件 `trash/` 默认保留 3 天、最长 7 天，自动清理并写审计；标记 `keep` 的条目跳过；purge 只在删除成功后写记录。
7. **禁止散落**：项目根、源码目录、系统临时目录出现未登记文件即视为治理失败；不得用“临时放一下”绕过。
8. **文档/运行时/包一致**：代码、运行时、包、CLI/MCP 工具或配置变更后，同轮更新 README/SKILL/PLAN/DESIGN/MCP-SETUP/CHANGELOG/版本清单；旧文档进 history 或标 `[历史归档]`；交付前跑 `memory governance consistency --project <root>`，不通过不得 pass/交付。

## 六目录唯一口径（1.5.13）

- `docs/`：治理与评审留痕（约束/规范/模板、台账、评审/验收记录、治理日志、治理机制设计文档）；项目业务方案、规格书、报告、说明等成果 → `output/`。
- `output/`：我方工作成果与交付件（方案/规格书/报告、定稿响应文件、PPT/讲稿、问答、对照索引、demo/原型、最终压缩包、经验总结、随包说明）；`output` 不等于可公开，内部敏感成果标「内部/禁外发」。
- `programfiles/`：甲方/外部原始输入与基础材料（采购文件/URS/澄清、参考资料/竞对/公司介绍、原始数据、历史案例及扫描件、原始截图/素材、第三方源码包/运行时）；独立子项目默认挂载 `programfiles/<子项目>/`。
- `scripts/` 工具；`history/` 旧版归档；`trash/` 待删/已否决。判定顺序：治理评审→docs；外部原始输入→programfiles；我方成果→output；工具→scripts；旧/废→history/trash；判不了停下问人；**不按扩展名猜**。
- 子项目：三件套齐全=独立根；父根只登记一行子项目指针（位置 `programfiles/<slug>/AGENTS.md`），不登记/扫描内部文件；`init --subproject` 创建；疑似三件套不全/仅 AGENTS/未登记指针按 `project-governance` 诊断规则处理。

## 执行步骤

1. 冻结变更前后文件清单（以文件系统为准，不靠记忆）。
2. 判定目标目录：用 `memory governance classify --path <path>` 或六目录规则；无法判定就停下问用户。
3. 移动/新建/删除后，逐文件登记 `docs/资产台账.md`；删除保留原行并改有效性；临时件清理删行并登记审计。
4. 旧版本移入 `history/`，并在台账备注份数/位置。
5. 临时资产写入 `~/.agent-memory/tmp/<agent>/tmp-*`，任务结束由 sweep 回收。
6. 运行 `memory governance check --project <dir>`：必须 `missing=0`、`ghost=0`；未通过不得写 pass、不得交付。
7. 运行 `memory sweep status` 查看 trash/临时根占用；必要时 `memory sweep --dry-run` 预演、`memory sweep` 执行，审计不删。

## 常用命令

```text
memory governance classify --path <path>
memory governance check --project <dir>
memory ledger scan --project <dir> --json
memory sweep --dry-run
memory sweep status
memory sweep config --set trashDays=3
```

## 失败处理

- `missing>0`：补登记台账，不静默新增重复行。
- `ghost>0`：核对路径，文件已删除的保留原行并改有效性。
- 根目录出现未归位项：先 classify/移动，再 check；不得直接删除。
- trash 超期未清：先查 `sweep status/config`，再预演；不得手工清空审计。

## 禁止

- 不在项目根新增文件。
- 不把脚本/日志/截图/导出物散落在源码目录或系统临时目录。
- 不跳过 `governance check` 与台账登记。
- 不删除历史资产；普通删除保留原行。
- 不用 `tmp-` 前缀之外的临时命名。
