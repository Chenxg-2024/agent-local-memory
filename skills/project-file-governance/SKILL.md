---
name: project-file-governance
description: 项目文件与临时资产治理：根目录只放 AGENTS.md/progress.md 与六目录、资产归位登记台账、旧版本进 history、临时文件统一 tmp- 前缀放统一临时根、trash 3/7 天自动清理；在新建/移动/删除文件、写脚本/日志、整理根目录时使用。
version: 1.5.12
priority: 0
category: "项目治理"
---
# project-file-governance 使用规范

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
