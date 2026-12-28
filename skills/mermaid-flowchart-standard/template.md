# v4 模板：单一源 `flow.json` → 干净图 + 节点表 + 执行计划

> 作者：Ansel · Chen
> 生成物禁止手改；只改 `flow.json`，再运行校验生成命令。
> 可直接运行的最小完整示例见 `examples/minimal.flow.json`；不要从空 `nodes: []` 开始（校验会拒绝）。

## 1. 目录结构

```text
flowchart/
  flow.json              # 唯一源
  flow.mmd               # 生成：Mermaid 拓扑图（用户）
  flow.nodes.md          # 生成：节点总表 + 完整字段明细
  flow.exec.json         # 生成：agent 执行计划（含 plan.start / plan.next / plan.terminal，无 order）
  flow.check.json        # 生成：校验报告
```

## 2. 流程图（Mermaid 只画拓扑）

```mermaid
%% generated from flow.json by mermaid-flowchart-standard v4; do not edit; sourceSha256=<hash>
flowchart TD
  subgraph sg_1["入口与执行"]
    n_START(["START 开始"])
    n_G01["G-01 执行动作"]
  end
  subgraph sg_2["收尾"]
    n_END(["END 结束"])
  end
  n_START -->|"启动"| n_G01
  n_G01 -->|"完成"| n_END
```

图里没有节点字段表、没有 30 字段；字段在 `flow.nodes.md` / `flow.exec.json`。  
异常边生成 `-.->`，并行/汇合边生成 `==>`；节点内部 ID 加 `n_` 前缀、subgraph ID 加 `sg_` 前缀，避免 Mermaid 保留字冲突。

## 3. 节点关键字段（完整 34 字段见 SKILL.md）

```json
{
  "id": "G-01",
  "kind": "action",
  "group": "S1",
  "name": "执行动作",
  "desc": "执行动作并产出证据",
  "actor": "ALM",
  "role": "master",
  "trigger": "入口触发",
  "entry": "START 后",
  "inputs": ["输入"],
  "hostFallback": "MCP 显式调用",
  "anchor": "file.mjs fn",
  "command": "node test.mjs",
  "permissions": "只读/可写边界",
  "budget": "≤1s；并发 1",
  "idempotency": "按 ID 幂等",
  "outputs": ["产物路径"],
  "decision": "无",
  "assertions": ["断言通过"],
  "evidence": ["日志/trace"],
  "userPrompt": "用户可见提示",
  "state": "task-store",
  "recovery": "恢复/回滚点",
  "errors": "错误码/重试/回退",
  "termination": "完成定义",
  "gate": { "type": "none", "note": "无" },
  "tests": ["T-01"],
  "requirements": ["spec/task"],
  "validation": "check-flowchart --strict",
  "risks": ["风险/未决问题"],
  "scope": "project",
  "retention": "taskEventDays",
  "perfBaseline": "无",
  "views": { "user": "图中 G-01", "agent": "flow.exec.json#G-01" }
}
```

- `start/end` 节点只需核心字段 `id, kind, group, name, desc, actor, role, views`；其余可选。
- 若流程有 `stateMachines`，所有节点必须加 `stateRef: { "machine": "task", "state": "doing" }`。
- 需要七要素拍板的节点：`gate: { "type": "seven-elements", "note": "..." }`，并填 `userQuotes: ["用户原话"]`。
- 并行分支节点必须 `role: "worker"` 且加 `lease: { "holder": "worker-1", "heartbeatMs": 5000, "timeoutMs": 15000, "takeover": "master" }`。

## 4. 并行定义

```json
{
  "id": "P-01",
  "forkNode": "F-01",
  "joinNode": "J-01",
  "branches": ["W-01", "W-02"],
  "policy": "all",
  "quorum": null,
  "onPartialFailure": "标 blocked；master 重派或用户七要素拍板",
  "cancelSiblings": false,
  "arbitration": { "arbiter": "master", "escalation": "无法仲裁时升级用户七要素拍板" }
}
```

## 5. 生成与校验

```text
node scripts/check-flowchart.mjs --source flow.json --out out --strict --base <repo>
node scripts/check-flowchart.mjs --source flow.json --verify-out out --strict --base <repo>
node scripts/check-flowchart.mjs --template
node scripts/check-flowchart.test.mjs
```

`--verify-out` 重新生成并与已有产物比对，不一致（手改/过期/缺失）退出非 0。`--strict` 把 warning 也判失败。

执行规则：`plan` 只有 `start/next/terminal`，没有遍历 `order`；从 `start` 开始按当前节点查 `next` 选边，并行/汇合语义见 `parallel[]`。修改/升级后重新生成四产物；旧产物 `--verify-out` 失败属预期。

<!-- wm:5bf6a7d012 WMA:Ansel · Chen byline=0 orig=5b223e20e4bd9ce88085efbc9a416e73656c20c2b7204368656e225d -->
​‌​‌​​​​​​​​‌​‌‌‌​‌​​​‌‌‌​‌‌​‌​​‌‌​‌‌​​​‌​‌​​‌​‌‌‌​‌‌​‌​‌‌‌​​‌‌​​‌‌​‌‌‌‌‌‌​‌‌​‌​