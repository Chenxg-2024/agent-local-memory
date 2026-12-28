# v3 → v4 迁移映射与存量清单

> 作者：Ansel Chen 2026-12-27

## 1. 存量 v3 文件清单（只读核对）

在 `~/.agent-memory/skills/global/mermaid-flowchart-standard/` 旧目录：只有 v3 的 `SKILL.md`、`template.md`、`scripts/check-flowchart.mjs`，**没有 v3 流程图文档**（模板是占位示例）。
工作区只读扫描到 1 组 v3 流程图文档：

- `plugin-glm/docs/reviews/v0.11.6-fixed-r1/flowcharts-v3.md`（相对 plugin-glm 项目根）
- 同目录 `flow-node-table.json`（schema 1；3 张图、41 个节点；字段与 v3 30 字段对应）

本次不自动改写这组 v3 文件（属于 plugin-glm 项目资产）；v4 不做 `--legacy-embedded` 运行兼容。该 v3 文件保持只读，迁移时按下面映射重建 `flow.json`，校验通过后再替换并使用 v4 生成物。

## 2. v4 旧格式裁决

- **不实现** `--legacy-embedded` / v3 标签解析兼容；旧 v3 文档保留归档只读。
- 新流程全部用 `flow.json`（schema 4）；v3 迁移按下面映射人工/一次性工具转换。
- v4 生成物图里只保留 `ID + 名称`，30 字段进入 `flow.nodes.md` / `flow.exec.json`。

## 3. 节点字段映射（v3 30 → v4）

| v3 字段 | v4 字段 | 备注 |
|---|---|---|
| 节点ID | `id` | 唯一；内部 Mermaid ID 用 `n_` 前缀 |
| 节点名称 | `name` | 长度 ≤80 |
| 功能描述 | `desc` | |
| 所属流程/版本 | `flowId`（流程级）+ `version`（流程级） | 节点不再重复 flowId |
| 执行者/责任方 | `actor` | |
| 触发时机 | `trigger` | |
| 入口条件 | `entry` | |
| 输入/前置依赖 | `inputs[]` | |
| 宿主能力/降级 | `hostFallback` | |
| 锚点 | `anchor` | |
| 命令/工具/参数 | `command` | |
| 权限/授权/数据边界 | `permissions` | |
| 超时/预算/并发 | `budget` | |
| 幂等/锁/去重 | `idempotency` | |
| 输出/产物路径 | `outputs[]` | |
| 判断条件 | `decision` | |
| 客观断言/验收标准 | `assertions[]` | |
| 证据/日志/trace位置 | `evidence[]` | |
| 用户可见提示/文案 | `userPrompt` | |
| 状态机/持久化位置 | `state` + `stateRef` | 有 `stateMachines` 时必填 `stateRef` |
| 恢复点/备份/回滚 | `recovery` | |
| 错误码/重试/回退/降级/升级 | `errors` | |
| 终止/取消/完成定义 | `termination` | |
| 人工门禁/拍板 | `gate` | v4 为对象 `{type,note}`；七要素带 `userQuotes` |
| 关联测试/验收用例ID | `tests[]` | |
| 关联需求/spec/缺陷 | `requirements[]` | |
| 自动校验 | `validation` | |
| 假设/风险/未决问题 | `risks[]` | |
| 作用域 | `scope` | |
| 用户视图/agent视图 | `views` | 对象 `{user,agent}`；agent 必须含节点 ID |

v4 新增字段：`kind`（节点类型）、`group`（分组）、`role`（主从角色）、`retention`（引用流程保留参数）、`perfBaseline`（性能基线）、`refs`（引用文件/测试，可选）、`lease`（并行分支租约，条件必填）、`stateRef`（状态机引用，条件必填）、`userQuotes`（用户原话支持项，七要素门禁条件必填）、`inputSchema`/`outputSchema`（可选契约）。

## 4. 图级字段映射（v3 14 → v4）

| v3 字段 | v4 字段 |
|---|---|
| 流程ID | `flowId` |
| 流程名称 | `name` |
| 目的 | `purpose` |
| 范围 | `scope` |
| 非目标 | `nonGoals` |
| 适用版本 | `version` |
| 参与角色 | `roles` |
| 外部系统 | `externalSystems[]` |
| 全局入口/出口 | `entry` + `exits[]` |
| 关联 spec/tasks/tests | `specTasksTests[]` |
| 变更记录 | `changeLog[]` |
| 维护人 | `owner` |
| 图例 | v4 由生成器固定图例规则（`-->`/`-.->`/`==>`、圆角/菱形/六边形）+ 文档说明 |
| 状态 | `status`（`draft/review/active`）+ `review.status`（`draft/review/signed`） |

## 5. 迁移完成条件

1. `flow.json` 通过 `check-flowchart --strict`；
2. `flow.mmd` 只含拓扑，无字段嵌入；
3. `flow.nodes.md`/`flow.exec.json` 与源 hash 一致；
4. 评审更新 `review`；`active` 必须有 `signoff`；
5. 旧 v3 文件不删除，保留归档只读。

<!-- wm:d4ce5e79f5 WMA:Ansel Chen byline=0 orig=5b223e20e4bd9ce88085efbc9a416e73656c20c2b7204368656e20323032362d31322d3237225d -->
​‌​‌​​​​​​​​‌‌​​​​​‌​​‌​‌​‌​‌‌‌​‌‌​​‌‌‌‌​‌​​​‌​​‌​‌‌​​​​‌‌‌​‌‌​​‌‌‌‌‌​​​​‌​‌‌​‌​