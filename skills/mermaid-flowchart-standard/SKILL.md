---
name: mermaid-flowchart-standard
description: 当需要画、修改、评审可执行流程图，或按“先图后码”实施功能/缺陷/流程变更时使用。v4 用单一源 flow.json 生成干净的 Mermaid 拓扑图、节点表、agent 执行计划 JSON 和校验报告；图里不嵌字段表，支持边、并行 master/worker、fork/join、状态机、保留参数、门禁与严格校验。
version: 1.6.0
priority: 1
category: "流程与图表"
---

# Mermaid 流程图与可执行流程规范 v4

> 作者：Ansel Chen 版本：v4（2026-12-27）
> 位置：ALM 全局 skill 目录源副本 / 包内 `skills/mermaid-flowchart-standard/`（builtin P1，按需加载）
> 放置说明：本副本随 ALM 源码/安装包作为 builtin P1 分发；注册与宿主同步由 ALM skill-registry/sync 执行，不手改宿主。

## 定位：静态流程契约，不是运行时协调器

v4 定义并校验“可执行的静态流程契约”：流程、节点、边、并行域、状态机、保留参数、门禁、验收证据与测试关联。
它**不实现**运行时调度器、租约服务器、`/goal` 状态存储、每轮注入或宿主进程管理；这些属于 ALM 运行时。v4 只提供可校验的字段与执行计划 `plan`，让 agent 能按节点/边执行、把证据回写到 `flow.json` 后再生成校验。

## 核心原则

1. **单一源**：`flow.json`（schema 4）是唯一事实源。
2. **图只画拓扑**：`flow.mmd` 只显示开始/结束、节点 ID + 短名称、判断、带标签箭头、fork/join、异常/终态。**禁止把节点字段、长说明或表格塞进节点标签**。
3. **同源双视图**：`flow.nodes.md` 给人看，`flow.exec.json` 给 agent 读；二者由 `flow.json` 生成，ID/字段/hash 一致。
4. **先图后码**：需求/缺陷/流程变更 → 改 `flow.json` → 生成 → 校验全绿 → 评审签字 → 再改代码。
5. **生成物禁止手改**：改源后重新生成；`--verify-out <dir>` 检查已有生成物是否与源一致，不一致即失败。
6. **回填 = 改源**：测试结果/证据回填到 `flow.json` 节点字段，再重新生成；不直接改 `flow.nodes.md`/`flow.exec.json`。

## 唯一源 `flow.json`

### 流程级必填字段

- `schema`：固定 `4`
- `flowId`, `name`, `version`, `status`（`draft | review | active`）, `owner`, `purpose`, `scope`, `nonGoals`
- `roles`：`{ user, master, workers[], reviewer }`
- `groups`：分组键 → 标题（生成 subgraph）
- `externalSystems[]`, `entry`, `exits[]`
- `specTasksTests[]`, `changeLog[]`（每项含 `version/date/note`）
- `review`：`{ reviewers[], signoff, status }`；`status` 为 `draft | review | signed`；`flow.status=active` 或 `review.status=signed` 时 `signoff` 必须非空
- `retention`：`{ goalSupportDays, taskEventDays, handoffDays, rawSnapshotDays, auditDays, confirmedMemory, hostSession }`
  - 天数字段允许 `1..3650` 整数、`forever`、`off`（`confirmedMemory` 不允许 `off`）；
  - `hostSession` 必须为 `never`：ALM 只记录引用/摘要，不删除宿主自己的会话记录。
- `stateMachines[]`：`{ id, initial, states[], transitions[{ from, event, guard, to }] }`
- `parallel[]`：`{ id, forkNode, joinNode, branches[], policy, quorum, onPartialFailure, cancelSiblings, arbitration }`
- `nodes[]`, `edges[]`

### 节点字段

所有非 `start/end` 节点必填（英文键/中文标签）：
`id 节点ID, kind 节点类型, group 分组, name 节点名称, desc 功能描述, actor 执行者, role 角色, trigger 触发时机, entry 入口条件, inputs 输入/前置依赖, hostFallback 宿主降级, anchor 锚点, command 命令/工具/参数, permissions 权限/数据边界, budget 超时/预算/并发, idempotency 幂等/锁/去重, outputs 产物路径, decision 判断条件, assertions 客观断言, evidence 证据位置, userPrompt 用户提示, state 状态持久化位置, recovery 恢复点/备份/回滚, errors 错误码/重试/回退/降级/升级, termination 终止/取消/完成定义, gate 人工门禁/拍板, tests 关联测试, requirements 关联需求, validation 自动校验, risks 假设/风险/未决问题, scope 作用域, retention 保留参数引用, perfBaseline 性能基线, views 用户/agent视图`

- `kind`：`start | end | action | decision | fork | join`
- `role`：`user | master | worker | reviewer | system`
- `start/end` 节点只需核心字段：`id, kind, group, name, desc, actor, role, views`；其余字段可选，若提供则同样校验。
- 数组字段至少一项；不适用填 `["无"]` 或 `["不适用（原因）"]`。
- `gate` 是对象：`{ type: "none" | "user" | "seven-elements" | "glm-review", note: "非空说明" }`。`type=seven-elements` 时必须提供非空 `userQuotes[]`（用户原话支持项）。
- `retention` 是 `"无"` 或 `flow.retention` 的键名（如 `"taskEventDays"`）。
- `views` 是 `{ user, agent }`；`views.agent` 必须包含本节点 ID（如 `flow.exec.json#G-01`）。

可选/条件字段：
- `stateRef`: `{ machine, state }`；当 `stateMachines` 非空时所有节点必填，引用必须合法；为空时可省略。
- `lease`: `{ holder, heartbeatMs, timeoutMs, takeover }`；并行分支节点必填；`holder` 必须在 `roles.workers` 中。
- `userQuotes[]`：用户原话/纠正支持项（字符串数组）；`gate.type=seven-elements` 时必须非空。
- `refs`: `{ files: [], tests: [] }`；`--base <dir>` 时检查存在且不越出 base。
- `inputSchema`, `outputSchema`：输入/输出契约说明（可选字符串）。

### 边字段

必填 `id, from, to, label, type`；`type` 为 `normal | error | parallel | join`。
可选 `condition, priority, timeoutMs, evidence`；**join 策略只在 `parallel[].policy` 单处定义**，不在边重复。
所有边必须有非空 `label`；判断节点 ≥2 条带不同标签出边；非终态 ≥1 条出边；开始无入边；结束无出边；所有节点从 `entry` 可达且可到达某 `exit`。

### 并行与仲裁

- `parallel[]` 的 `forkNode` 必须是 `kind=fork`，`joinNode` 必须是 `kind=join`；fork 出度 ≥2、join 入度 ≥2；
- `branches[]` ≥2、不可重复、分支节点 `role=worker`、必须有合法 `lease`；分支不可跨并行定义共用；
- fork 到每个分支、每个分支到 join 必须可达；
- fork 的每条出边终点必须属于 `branches[]`；join 的每条入边起点必须属于 `branches[]`；分支到任何 exit 的路径必须经过 join（不得绕过 join 直达 exit）；
- `policy`：`all | any | quorum`；`quorum` 时给 `1..branches.length` 的整数 `quorum`；
- `onPartialFailure` 非空字符串；`cancelSiblings` 布尔值；
- `arbitration`：`{ arbiter: "master" | "user" | "glm", escalation: "非空升级说明" }`。

## 生成物与命令

```text
node scripts/check-flowchart.mjs --source flow.json --out <dir> --strict
node scripts/check-flowchart.mjs --source flow.json --verify-out <dir> --strict
node scripts/check-flowchart.mjs --source flow.json --strict [--base <dir>]
node scripts/check-flowchart.mjs --template
node scripts/check-flowchart.test.mjs
```

| 产物 | 用途 |
|---|---|
| `flow.mmd` | Mermaid `flowchart TD` 纯拓扑；`-->` 正常、`-.->` 异常、`==>` 并行/汇合；用户看 |
| `flow.nodes.md` | 节点总表、边表、并行、状态机、执行计划、保留参数、完整字段明细；用户/评审看 |
| `flow.exec.json` | 完整节点/边/并行/状态机 + 派生 `plan{start, next, terminal}` + `sourceSha256`；agent 执行计划（无 `order`；禁止按遍历顺序施工） |
| `flow.check.json` | `ok/errors/warnings/counts/sourceSha256/generated`；门禁证据 |

- `--strict` 下所有 warning 也判失败。
- `--verify-out <dir>` 重新计算四份产物并与目录内文件比对；缺失或手改/过期即失败；只读不写，报告中含 `verifyOut{ok,mismatches}`。
- `--out <dir>` 与 `--verify-out <dir>` 不能同时使用。
- `--base <dir>` 校验 `refs` 文件存在。
- 生成物头部含 `sourceSha256` 和“generated / do not edit”；源变化后重新生成。
- `plan` 是静态导航：从 `start` 出发，按当前节点查 `next` 选边；`plan` 不含 `order`，**禁止按任何遍历顺序施工**；并行/汇合语义见 `parallel[]`。
- 修改/升级源或工具后必须重新生成四产物；旧产物 `--verify-out` 失败属预期。

## 校验规则（任一失败退出非 0）

1. 流程级/节点/边/并行/状态机/保留参数/评审必填与枚举；`flow.status=active` 或 `review.status=signed` 必须有 `signoff`；
2. 节点 ID 唯一、合法、内部 Mermaid ID 冲突检测；`entry`/`exits`/边端点必须存在；
3. 开始/结束语义、判断出度与不同标签、非终态出边、可达性、无孤立/死路；
4. 并行 fork/join 类型、出/入度、分支数量/唯一/worker/lease、策略/quorum、仲裁、可达性、域不重叠；
5. 状态机状态/转换引用、重复、初态；存在状态机时节点 `stateRef` 必须合法引用；
6. `gate` 结构、七要素门禁的 `userQuotes`、`retention` 引用与 `hostSession=never`、`views.agent` 指向节点 ID；
7. 可选 `--base` 引用文件存在且不越出 base；
8. 生成物中节点标签只含 `ID + 名称`，不嵌字段/表格；`--verify-out` 检查产物一致性。

## 工作流门禁

1. 需求/缺陷 → 改 `flow.json`；
2. 跑 `check-flowchart --strict --out <dir>`；
3. 生成图/表/执行计划 → 用户/评审查阅 → 更新 `review`（`signed` 必须有 signoff）；
4. 未通过校验/评审，不得改代码、打包或验收；
5. 按节点 `anchor` 改代码，测试结果/证据回填 `flow.json`（不是改生成物）；
6. 重新生成、重新校验；流程图/节点表/执行计划与代码同提交。

## v3 迁移

- v3 的“30 字段嵌入图 + 14 字段 `%%` + JSON”不再作为主格式；v4 不实现 `--legacy-embedded` 兼容，旧 v3 文件保留只读；
- 字段映射表和存量清单见 `MIGRATION-v3-v4.md`；
- 旧 v3 迁移：按映射表重建 `flow.json`（图/执行数据生成），校验通过后才替代旧文档。

## 注册与位置说明

本 skill 作为 ALM 内置 P1 Skill 随源码/包默认预装（内置 registry 9 项之一；P1 按需加载，不进入 P0 常驻索引）；是否同步到各宿主由安装/Skill 同步治理动作执行，本 skill 不自动写注册表或宿主配置。

## 文件布局

- `SKILL.md`：本规范
- `template.md`：模板与最小使用说明
- `MIGRATION-v3-v4.md`：v3 字段映射、存量清单与迁移裁决
- `REVIEW-v4.md`：R1–R6 评审意见、裁决、修订与最终结论留痕
- `scripts/check-flowchart.mjs`：校验/生成器
- `scripts/check-flowchart.test.mjs`：自动化测试
- `examples/minimal.flow.json`：可直接校验的最小完整示例
- 本地目录文件名为准；若分发/上传平台改写文件名（如去点/连字符），恢复本地原名后再运行布局测试与命令。

<!-- wm:2664394253 WMA:Ansel Chen byline=0 orig=5b223e20e4bd9ce88085efbc9a416e73656c204368656e20e78988e69cacefbc9a7634efbc88323032362d31322d3237efbc89225d -->
​‌​‌​​​​​​​​‌‌​​‌‌‌​‌‌‌​‌‌​​​‌​‌‌​‌​​‌​‌​​​​​‌‌​‌‌‌‌‌​​‌‌​‌‌​‌​​​​​​‌‌‌‌​​‌‌‌​‌​