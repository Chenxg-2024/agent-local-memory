# mermaid-flowchart-standard v4 评审与修订记录

> 作者：Ansel · Chen
> 日期：2026-12-27
> 状态：R6 通过（P0/P1/P2=0；P3 4 项非阻断）；已完成 plan.order 修复与收尾

## 1. 评审对象

- v3 → v4：单一源 `flow.json` 生成干净拓扑图/节点表/执行计划/校验报告；图里不嵌字段表；字段/边/并行/状态机/保留参数/门禁可校验；旧 v3 归档只读。

## 2. GLM 评审轮次

| 轮次 | taskId | 结论 | 主要问题 | 处理 |
|---|---|---|---|---|
| R1 | `task-my4ozeka-al334z` | 有条件通过 | P0 1（entry 悬空绕过校验）；P1 4（strict 空壳、生成物一致性未实现、exec 只是拷贝、租约/门禁/原话未结构化）；P2 9 | 见 `glm-r1-adjudication.md`；逐条接受/部分反驳后修订 |
| R2 | `task-my4p9296-q8npo4` | 上传失败（已取消） | `upload-failed`，10 附件上传失败，不是评审结论 | 取消后缩减附件重提 |
| R2b | `task-my4pg0vf-s9nmot` | 有条件通过 | P0=0；P1 2（文件布局/命名、isMain 假成功）；P2 4（fork/join 无定义逃逸、箭头测试或断言、views.agent 短 ID、REVIEW-v4 缺失）；P3 若干 | 本文件 §3 |
| R3 | `task-my4po08b-twovbk` | 有条件通过 | P0=0；P1=0；P2 1（并行域边级逃逸：fork 多出边/join 域外入边/分支绕过 join）；P3 6 | 已修 P2-1；§3.5 回答 R3 质询；R4 核验 |
| R4 | `task-my4pya8v-f73lta` | 通过 | P0=0；P1=0；P2=0；P3 4（非阻断：多步分支说明、CRLF/BOM 正例、refs 越界用例、views 精确 pointer） | 可实施；落盘 v4，P3 留后续 |
| R5 | `task-my4qf9j7-ydtcv8` | 有条件通过 | P0=0/P1=0/P2=0；P3 4；关闭条件：无消费者 grep 证据、水印重打顺序；建议补并行 plan 断言 | 已补 r5-response 证据，送 R6 |
| R6 | `task-my4qi2hu-yasdtq` | 通过 | P0=0/P1=0/P2=0；P3 4 非阻断；质询无 | 实施 `plan.order` 删除并收尾 |

## 3. R2 裁决与修订

| 项 | 裁决 | 依据/处理 |
|---|---|---|
| P1-1 文件布局/命名 | 部分接受（核实本地实际名） | 本地实际文件为 `SKILL.md`、`template.md`、`MIGRATION-v3-v4.md`、`REVIEW-v4.md`、`scripts/check-flowchart.mjs`、`scripts/check-flowchart.test.mjs`、`examples/minimal.flow.json`；GLM 附件显示名被平台改名（`minimal-flow.json` 等），本地未改名。已新增“文件布局与 SKILL 声明一致”测试，R3 附本地清单证据。 |
| P1-2 isMain 假成功 | 接受 | 改为 `realpathSync` 两侧解析 + Windows 大小写不敏感比较；新增目录联接/符号链接调用测试，确保 CLI 真实执行。 |
| P2-1 fork/join 无定义逃逸 | 接受 | 校验所有 `kind=fork/join` 必须被某 `parallel[]` 引用，否则报错；补测试。 |
| P2-2 箭头测试或断言 | 接受 | 测试改为 `/==>\|"分支 A"\|/` 与 `/==>\|"提交"\|/` 的精确断言。 |
| P2-3 views.agent 短 ID | 接受 | 改为必须以 `#<节点ID>` 结尾的精确匹配；补失败用例。 |
| P2-4 REVIEW-v4.md 缺失 | 接受 | 新增本文件并加入 SKILL 文件布局；后续轮次更新。 |
| P3-1 lease 时序 | 接受 | 校验 `timeoutMs > heartbeatMs`。 |
| P3-2 非 quorum 策略的 quorum | 接受 | 非 quorum 且 quorum 非空时产生 warning（strict 阻断）。 |
| P3-3 refs 越界判断 | 接受 | 改为 `relative === '..' || relative.startsWith('..' + path.sep)`。 |
| P3-4 escapeLabel #/; | 接受 | 转义 `#`、`;` 及反斜杠/引号/管道/尖括号。 |
| P3-5 --template 缺模板 | 接受 | 读取失败返回非 0 并报错。 |
| P3-6 parseArgs 吞选项 | 接受 | 选项缺值/下一个是 `--` 时报错退出 2。 |
| P3-7 check.json 源改名误报 | 接受 | 移除 `sourceFile`/绝对路径；`check.json` 只含 flowId、计数、hash 等确定性字段。 |
| P3-8 迁移脚本 | 暂不做（P3） | 映射表 + 存量清单已提供（plugin-glm 1 组 v3，3 图/41 节点）；本次不自动转换该外部资产；如需要可另立迁移任务。 |
| P3-9 测试缺口 | 部分补 | 补布局、符号链接、fork/join 无定义、views 精确匹配等；其余 P3 作为非阻断。 |
| P3 其他 | 部分 | `--out`+`--verify-out` 同时使用报错；多 start 隐式约束在 SKILL 单入口规则中说明；不扩 P3 细枝。 |

## 3.5 R3 质询回答与 P2-1 修订（作者举证）

### P2-1 并行域边级逃逸 — 已关闭

- **回答 Q1**：根因是并行域校验只覆盖了节点被引用、fork/join 度数与可达性，没有把“边集合”和“exit 路径”纳入域边界；这会让 `policy/quorum/onPartialFailure/cancelSiblings/arbitration` 对域外边失效。已在 `check-flowchart.mjs` 的 `parallel.forEach` 补三条断言：① fork 的每条出边终点 ∈ branches；② join 的每条入边起点 ∈ branches；③ 分支到任何 exit 的路径必须先经过 join（反向绕过检测）。补 3 个失败用例：fork 多出边 `fork 出边终点不在 branches`、join 域外入边 `join 入边起点不在 branches`、分支直连 END `分支可不经 join 到达 exit`。
- **证据**：`scripts/check-flowchart.mjs` 的 parallel 段、`scripts/check-flowchart.test.mjs` 的“并行域边级逃逸”用例；本地测试 17/17 通过。
- **不采用“仅 warning”方案**：`policy=all` 时分支可提前 exit 会让 join 屏障不成立，属于会误导执行的语义漏洞；在 `active` 前必须阻断。

### 其他 R3 质询

- **Q2（strict + 单 worker）**：`roles.workers < 2` 保持 warning + strict 阻断，不提供假 worker/ack 字段；这是 v4 的有意取舍。需要单 worker 并行走严格门禁时，在 `roles.workers` 明确列出 ≥2 个 worker 或调整流程；不在本轮扩 P3 字段。
- **Q3（--verify-out 换行/BOM）**：已接受并修：比较前 `normText` 去 UTF-8 BOM、CRLF→LF；仍能在内容变化时失败；测试用手改 mmd 验证失败。
- **Q4（文件名）**：本地目录是唯一事实源，最终名固定为 `SKILL.md`、`template.md`、`MIGRATION-v3-v4.md`、`REVIEW-v4.md`、`scripts/check-flowchart.mjs`、`scripts/check-flowchart.test.mjs`、`examples/minimal.flow.json`；SKILL 已写“平台改写文件名后需恢复本地原名”。新增布局测试；不对上传显示名做双名兼容。
- **Q5（plan 定位）**：`flow.exec.json.plan` 是静态导航计划，不是运行时屏障调度器；`join` 屏障语义在 `parallel[]`（branches/policy/仲裁）中，运行时由 ALM 执行；SKILL 已明确“静态流程契约，不实现运行时调度器”。R6 进一步删除 BFS `order`，只保留 `start + next + terminal`，避免把遍历顺序误作施工顺序。
- **Q6（验证证据）**：本节与 §5 已补真实测试输出摘要和核心文件 SHA-256；R4 附件随 `REVIEW-v4.md` 一并提交。

## 3.6 R4 结论

- **结论：通过；P0=0、P1=0、P2=0。**
- R3 P2-1 关联合格：fork 出边终点 ∈ branches、join 入边起点 ∈ branches、分支到 exit 必过 join 三条断言均被核对；三个失败用例触发路径成立；并行域节点级与边级均关闭。
- 剩余 P3（不阻断）：① SKILL 补一句“分支最后一跳必须直接连 join，汇合前校验放 join 后或升格 worker”；② 补 CRLF/BOM 产物 `--verify-out` 正例测试；③ 补 refs `../outside.txt` 越界用例；④ views.agent 可进一步改为精确 `^flow.exec.json#<id>$` 或提供 nodeIndex。
- 质询清单：无（GLM 明确无需继续追问）。

## 3.7 R5/R6 `plan.order` 修复与收尾

- R5 `task-my4qf9j7-ydtcv8` 有条件通过（P0/P1/P2=0，P3=4）：要求提供无消费者 grep 证据、明确水印重打顺序；建议补并行 plan 断言。
- 无消费者证据：ALM 运行时代码库 0 匹配；`~/.agent-memory/skills` 仅本 skill 自身 9 处引用；`~/.config/opencode/skills` 0 匹配；`/goal` 示例源 0 匹配，输出目录仅生成物、无脚本消费者。
- R6 `task-my4qi2hu-yasdtq` 通过（P0/P1/P2=0，无质询）：同意删除 `plan.order`；保留 `plan{start,next,terminal}`；并行语义在 `parallel[]` 与边 `type`。
- 已实施：`buildPlan` 删除 BFS order；`flow.nodes.md` 不再输出 order 行，增加“从 start 按 next 选边、禁止按遍历顺序施工”；SKILL/template 同步；测试增加 `plan` 无 order、nodes.md 不含 order 行、并行 `F-01` 两条 parallel 边与 `J-01→END` 断言。
- 旧产物重生成提示：已写入 SKILL/template；修改后重新生成四产物，旧产物 `--verify-out` 失败属预期。
- 水印顺序：改正文 → `watermark.py add` → `watermark.py check` → 重跑测试/示例 → 按重打后哈希更新 REVIEW → REVIEW 再 add + check。
- R6 P3 非阻断（留后续）：多步分支/join 最后一跳说明、CRLF/BOM 正例测试、refs `../outside.txt` 越界用例、views.agent 精确 JSON Pointer。

## 4. 需求独立判断与反驳记录

- 四产物保留：`flow.mmd` 用户看、`flow.nodes.md` 查细节、`flow.exec.json` agent 执行计划、`flow.check.json` 门禁证据；`--verify-out` 同源核查。
- error 边强制 label：保留，图要求每条边有触发条件标签（异常写“失败/超时/异常”）。
- 不引入 ajv：保持零依赖、可复制运行；手写校验 + 自动化测试覆盖。
- `hostSession=never`：显式策略字段保留，不夸大其为复杂覆盖面。
- 范围控制：不实现运行时调度器/租约服务/`/goal` 状态存储/每轮注入；v4 只做静态流程契约与可执行计划。

## 5. 本地验证证据

- 测试命令：`node scripts/check-flowchart.test.mjs`
- 最近结果：`tests 17 / pass 17 / fail 0 / duration_ms 约 0.51s`（2026-12-27，本机 Node）。
- 示例命令：`node scripts/check-flowchart.mjs --source examples/minimal.flow.json --out <tmp> --strict` → `ok: true`，生成四产物；`flow.mmd` 只含 `flowchart TD`、节点 ID/名称、带标签边；`flow.exec.json` 含 `plan.start/next/terminal`（无 order）；`--verify-out` 通过，手改失败。
- `/goal` 示例重新生成：20 节点/24 边/1 并行/1 状态机，`ok: true`；`flow.exec.json.plan` 无 order，`flow.nodes.md` 无 order 行且含执行规则；`plan.next['F-01']` 两条 parallel 边、`plan.next['J-01']` 到 END。
- 核心文件 SHA-256（水印重打后）：
  - `SKILL.md`：`f414ada4557fde290b9e38d27ca185360e85c54f728fe76e6b57336bb095e784`
  - `template.md`：`e3ef34d2db6125fc5a43502eaff46a5417fa8e8bd1278162aebc22c0596a8882`
  - `MIGRATION-v3-v4.md`：`edacaba79944a41f180b7ef32abca1edbb9a855c8529aa8fe09450e1e6cdb71a`
  - `scripts/check-flowchart.mjs`：`b48761ccb25382ef92e797e2c3fabde3341a798b324d91b889850112262cd2af`
  - `scripts/check-flowchart.test.mjs`：`07c63fa08b47eb182fe17b7f30f8a4a32d2a239a93168f26947f67780ee76a97`
  - `examples/minimal.flow.json`：`7bb6522acb113cb443f26db0c40e2b8ff27ffb6ee1d2af7f755f0884853b00f3`
- 最新 `--out` + `--verify-out`：`ok: true`；手改 mmd 后 `--verify-out` 失败（测试覆盖）。

<!-- wm:308a4bb466 WMA:Ansel · Chen byline=0 orig=5b223e20e4bd9ce88085efbc9a416e73656c20c2b7204368656e225d -->
​‌​‌​​​​​​​​‌‌​‌‌‌​​​​‌‌‌​‌​‌​‌‌‌​‌​​​​​​‌​‌​‌​‌‌‌​​‌‌‌‌​‌‌‌‌​‌​‌​​‌‌​​‌‌‌​​‌​‌​