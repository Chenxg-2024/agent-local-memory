---
name: agent-local-memory-journal
description: 本机跨 agent 持久记忆：项目/全局分域、记忆分级 P0–P6（P0 铁律置顶注入；P1–P4 每轮有资格按需相关性召回；P5/P6 不自动注入）、蒸馏阶梯 P4 明细→P3 要点→P2 专题→P1 规律→P0 铁律（蒸馏产物只落项目域，P0 仅候选/用户确认）、相似记忆合并蒸馏（GUI 勾选/CLI merge）、事实层不衰减、关键词+向量混合召回、结构化版本与两跳实体、Web GUI、autoGui 自启动、MEMORY.md 摘要、备份与自愈、Hindsight bank 发现。适用于 OpenCode / WorkBuddy / Codex / Hermes / Pi / Loomy 及任何支持 MCP 或 shell 的 agent。需要跨会话记住事情、沉淀长期事实、检索历史上下文、迁移 Hindsight 记忆或排查记忆问题时使用。
version: 1.5.14
platforms: [windows, linux, macos]
metadata:
  hermes:
    tags: [memory, recall, cross-agent, hindsight]
    related_skills: []
---

# agent-local-memory-journal 使用规范

## 开工许可闸门（先理解与方案 → 提疑问 → 再问是否动手）

> 与 AGENTS.md「## 开工许可闸门」、全局 P0「任务与方案」同口径；本插件/技能管理的任何文件或代码改动都须先过此闸门。

- **提请拍板前置**：向用户提请选择/批准/定范围/接受风险前，必须先加载 `decision-briefing-seven-elements` 并输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁止只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再变成拍板阻塞。
- 新建/修改/删除文件或代码、改配置、安装/卸载、打包等有副作用操作前（含运行测试/构建/格式化/安装依赖/远端推送/外部 API/消息邮件；纯只读命令除外），按序：① 复述理解并给方案/选项（写方案/评审/进度到本项目 docs/、progress.md 不算动手）；② 提 P0 阻塞与 A 类（关键决策/范围类）疑问；③ 明确问“是否开始动手”，收到明确许可才执行。
- 许可判定：许可只针对该问的回答或用户本人主动明确开工指令；需求描述/祈使句（“把 X 改成 Y 并打包”）只算需求；否定/条件/转述指向动手本身或外部事件不算许可，指向“不要再问/自身无疑问直接开始”算；看语气/对象/说话人，不按关键词；对闸门问题的肯定回答（好/可以/行/OK/开始）算许可，同一词其他语境不算；主动开工指令指向已呈现/已落盘方案视为步骤 3 完成，否则仍先复述方案并一次确认。
- “你明白我的意思了吗 / 你是否能够更改和理解 / 你看看这个源码 / 能否修改”等探讨或确认问句不算许可，只做理解、方案与提问；只读分析不算动手但不得顺带修改。
- **已锁定自动行为清单（仅限以下，清单外不得引用/扩大解释）**：清理、trash、P0 写入（须先走写入三问）、对话结论自动捕获、progress/台账登记。以上视为已通过本闸门，不再就“是否动手”逐次询问；P0/持久记忆写入仍须按“记忆边界·写入三问”逐条回答三问后执行，本闸门不豁免记忆写入三问。

## 0.1 MCP 插件管理与一致性（1.5.9）

```text
memory mcp list|detect|install|adopt|enable|disable|autostart|start|stop|uninstall
memory mcp install <dir> --agents opencode,pi --yes
memory mcp latest [--repo Chenxg-2024/plugin-glm] [--refresh] [--json]
memory mcp install --github Chenxg-2024/plugin-glm --agents opencode --yes [--no-run-installer]
memory governance consistency --project <dir> [--json] [--package <dir>] [--runtime <dir>] [--release]
memory projects repair --dry-run|--apply
memory projects assign --pid <id> --path <dir> [--apply]
```

- GUI“MCP 插件管理”支持目录或 ZIP 包；ZIP 自动解压到 `~/.agent-memory/mcp-plugins` 纳入管理；已知 plugin-glm 先执行其 install.ps1（NonInteractive/Yes/WriteMcp），再按 agent 安装/启用；autostart 可关；插件 skill 自动纳入 P1 全局。外部插件提供 MCP 工具示例（非本包内置；ALM 不调用/不代理）：`glm_wait(timeoutSec)`、`glm_status`。
- **1.5.13 协议 v0.4**：`memory mcp capabilities [--json]`、`install <dir|zip> --agents ... --yes [--dry-run]`、`adopt <预留目录> --yes [--dry-run]`、`rollback plugin-glm --yes [--dry-run|--restore-config]`、`probe plugin-glm [--deep]`、`log`；`/health` 身份 `plugin/root/version/pid/port/ready/scheduler/logBytes`（不依赖登录）；`serviceEnabled` 托管开关 + `pausedByUser` + 全局开关三层语义与 Guardian；GUI 回滚/探测/接管/健康/dry-run/托管开关；`zipball` 仅显式 `--allow-zipball`；ALM 不调用/不代理 GLM 业务工具；ALM 1.5.13 实机联调/T1–T32 联合验收待完成。
- GitHub latest（1.5.12）：仅白名单 Chenxg-2024/plugin-glm；assets=[] 回退 zipball；CLI 与 GUI 均支持；下载不等于可运行，需确认；真实下载修复 API Accept 415。
- P0 候选确认（1.5.12）：卡片展示候选内容、为什么能升级、来源/引用、匹配现有 P0、前→后变化与操作按钮；测试/合成污染候选先隔离为只读审计，不进入确认；确认动作有 runtime 覆盖。
- 缓存审计（1.5.12）：cache-audit 按实际上下文档位动态取 target；无判定目标时文本省略；固定 98.5 只作 192000 档/历史基线。
- 代码/运行时/包变更必须同轮更新 README/SKILL/PLAN/DESIGN/MCP-SETUP/CHANGELOG/版本；历史文档标 `[历史归档]`；交付前 consistency 不通过不得 pass。

## 0. 治理命令（1.5.2）

> `{GOVERNANCE}` 是安装器注入的稳定入口绝对路径（解析 `runtime.json` 后调 `engine/cli.mjs`）；未安装运行时退出码 2。只复制 SKILL.md 不构成可执行复用，独立复用需要“运行时 + `bin/governance.mjs`”。

```text
{GOVERNANCE} init|sync|check|classify|upgrade ...
memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive ...
memory p0-candidates [--confirm <id|all>|--reject <id>|--undo-reject <id>|--defer <id>|--merge <idA>,<idB>|--resolve <idA>,<idB> --keep keep-a|keep-b|merge]
```

P0 候选默认不生效，确认后才晋升；冲突支持合并/优先级/人工裁决；写三件套前必须 `{GOVERNANCE} check` 通过。

## 0. 独立包与验收（1.5.2）

- Windows x64 包内自带 Node、模型、onnxruntime、VC++；解压即用。
- GUI 打开即用（`memory gui`/`start-gui.cmd` 使用 `--no-auth`），API 与审计带 SHA256。
- Linux/macOS 有 `install.sh`；完整向量需对应平台 Node/onnxruntime，缺二进制标 BLOCKED。
- 合并蒸馏为自动：GUI 勾选后一键合并，CLI `memory merge <ids>`；不手填标题/正文。
- P0 同类去重：写入前归一化比对，≥0.85 合并 refs/tags 不新增；极性冲突只告警。
- 安装自检：`p0-check`（失败 `repair-rules`）→ `orphans --apply` → `migration-status`（新装 `--new-install`）→ `doctor`。
- 全量回归 48/48；P0 注入 `rules≥1` 且 system 每轮。

程序目录由 `~/.config/agent-local-memory/runtime.json` 的 `path` 记录；日常命令走便携入口 `~/.agent-memory/bin/`（不写死用户名，换设备/换目录仍可用）。
- 插件启动日志必须带 `build`（如 `1.4.7-shard-20261202`）；日志出现两个不同 build 就是新旧插件并存。安装器会扫描 `agent-*memory*` 入口，重复项移到 `plugins-disabled`。
数据目录默认 `~/.agent-memory/`（Hermes 拷贝式安装时为 `{hermes-home}/agent-memory/data/`）。
接入方式可单用或并用：**MCP 工具** / **CLI** / **自动注入** / **MEMORY.md 摘要**。

## 1. 什么时候用

| 场景 | 动作 |
|---|---|
| 用户说了半年后还要算数的口径、偏好、约定 | `memory add "..." --kind fact --scope global` |
| 项目内的决策、进展、坑 | `memory add "..."`（默认本项目） |
| 记不清之前讨论过什么 | `memory search "关键词"` |
| 会话开始想快速回顾 | 先读项目根 `MEMORY.md`（若存在） |
| 写入后让摘要同步 | `memory digest` |
| 不确定记忆系统是否正常 | `memory doctor` |
| 需要人工查看 / 编辑 / 批量操作 | 打开 Web GUI（默认 `http://127.0.0.1:8784`） |

## 2. CLI

回归：`opencode-freeze` / `system-observe` / `system-stability` / `iron-snapshot` 均随 `run-all` 执行；全量 66/66。

Windows（PowerShell；cmd 把 `~` 换成 `%USERPROFILE%`）：

```
~\.agent-memory\bin\memory.cmd add "内容" [--kind fact] [--scope global] [--title 标题] [--tags a,b]
~\.agent-memory\bin\memory.cmd search "关键词" [--scope all|project|global] [--limit 20] [--json]
```

`add` 默认快写：只追加日志、不等待向量（多 agent 并发更快）。需要立即语义召回加 `--sync`（完整事务 + 建向量）；`--embed` 快写后补向量。

Linux / Hermes 包装器：

```sh
{hermes-home}/agent-memory/memory search "关键词" --limit 8
{hermes-home}/agent-memory/memory add "决策：使用 journal + snapshot 存储" --kind fact
```

常用命令：

| 类别 | 命令 |
|---|---|
| 记忆 | `add / search / list / forget / stats / config / digest / rules / conflicts / merge / merge-similar` |
| P0 巡检 | `p0-check / repair-rules`（安装与巡检必跑；缺 P0 返回非零） |
| Agent 巡检 | `patrol hosts / task / submit / report / stop / delete`（宿主 agent 审阅；只读报告；手动触发，无内置定时） |
| 孤儿/迁移 | `orphans [--apply] / migration-status [--new-install]`（三口径：真孤儿/缺登记/失效路径；dry 只读） |
| 分级蒸馏 | `priority <id> <0-9> / ladder [--apply] [--confirm-p0]` |
| 项目归一 | `associate [--apply]`（按证据推断）/ `associate --pid <id> --path <目录> [--apply]`（手工归位，占用则归并） |
| 迁移 | `import / export / import-bundle` |
| 维护 | `doctor / backup / restore / recover / purge / gc / redact` |
| 扩展 | `tune / cache-audit / habits / distill / jobs / skill` |
| 对话结论 | `conversations sync / conversations status / handoff` |
| 观测 | `logs\system-observe.jsonl`（每轮 system 哈希/分段；变化留全文） |

`--project {目录}` 指定项目（默认当前目录）；项目隔离由项目根目录哈希决定，全局域跨项目共享。

### 2.1 跨 agent 对话结论共享（1.5.13）

1.5.12 之前的自动捕获只存用户提问，不存 assistant 回答/结论；1.5.13 新增“每轮入口只读本机宿主会话库 → 把每轮最终 assistant 可见文本写为项目域 P4 临时 `auto-conclusion` 笔记”的共享通道（A agent 答完，B agent 下一轮可见）。

- **默认开关**：代码/安装包 `autoConclusion="off"`（不读宿主会话库）；仅用户明确 opt-in（`memory config --apply '{"autoConclusion":"on"}'`）才启用。本机已由用户 2026-12-18 明确批准开启。
- **只读 5 宿主**：OpenCode / Loomy（sqlite 只读）；Codex / WorkBuddy / Pi（JSONL 头尾窗口）；按项目身份只匹配当前项目 pid（子项目归子项目，不写父项目）；只读宿主文件，绝不写宿主库/JSONL。
- **记录口径**：`kind=note / priority=4 / scope=project / ephemeral=true`，`tags=["auto-conclusion","auto-capture","<host>"]`；`expiresAt = now + autoCaptureTtlDays*86400000`（沿用 1–30 天，代码默认 7；本机配置 30）；`captureKind="auto-conclusion"`，`origin={host,sessionKey(哈希),turnKey,viaHandoff,influencedBy,syncKey,capturedAt,turnTs}`；正文裁剪头 70%+尾 30% ≤ `autoConclusionMaxChars`（默认 1200）；走 `checkAutoCapture`/脱敏/内容闸门。**绝不写 fact/global/P0，不进 P0 候选/蒸馏**。
- **配额/去重/防回声**：每项目每日 `autoConclusionDailyMax`（默认 20，与提问 `autoCaptureDailyMax=30` 独立分账）；最新 turn 优先，>24h 未写丢弃 `stale`；同会话状态游标 + `syncKey` 去重；文本指纹去重（`skipped.echoDuplicate`）；通过 `origin.influencedBy`/`viaHandoff` 与 `logs/conversation-sync-state.json` 的 `handoffs["<host>:<sessionKey>"]`（`{injectedAt(最早), handoffIds, lastPromptHash}`，锁冲突追加 `logs/conversation-sync-handoffs.jsonl` 下次合并）判定复述不回流（阈值：写入去重 0.80/0.90；复述 viaHandoff 0.50/0.70；部分引用 influencedBy 0.20/0.15）。
- **注入通道（普通召回隔离）**：`auto-conclusion` 记录**不进入自动注入的普通历史召回池**；仅通过：
  - 新会话首轮 / 继续前文（`刚才|刚刚|前面|之前|上次|上一个|继续|接着|另一个 agent|另一个会话|刚才你|刚才说`）的 handoff 块：默认最多 1 条、整块 ≤400 字符，固定双 marker `<<auto-conclusion-handoff>>…<<end-auto-conclusion-handoff>>` + “未经核实/临时/可能过期”提示，追加到最新 user 消息（普通记忆块之后），预算优先序 P0 铁律 > 普通召回 > handoff；无稳定 session key 时按 `(project,host,promptHash)` 30 分钟内不重复注入；同会话已注入过的 id 不重复。
  - 显式 `memory search` / GUI 搜索，或 `memory handoff` / MCP `memory_handoff` 兜底（Hermes 等无自动宿主）。
- **命令**：
  - `memory conversations sync [--project <dir>] [--if-stale] [--force] [--host cli] [--json]`：`--if-stale` = 距上次成功同步 < `conversationSyncStaleSec`（默认 30s）且阶段 A 元数据无更新才跳过；不带 `--if-stale` 总是完整同步；`--force` 绕过 stale（新会话首轮用）。
  - `memory conversations status [--project <dir>] [--json]`：只读配置/最近同步 lastResult/sessions/handoffs/seen/失败计数（`logs/conversation-sync-failures.json`：count/consecutive/lastHost/lastReason，不显示正文）；`doctor` 也会提示累计/连续失败。
  - `memory handoff "<结论>" [--json]`：显式交接 1–4000 字符（不按 `autoConclusionMaxChars` 裁剪，仍受 `MEMORY_MAX_CHARS`/`checkAutoCapture` 闸门）；TTL 内同项目同文本 hash 幂等返回已有 id + `deduped:true`；`source=cli`（MCP 为 `source=mcp`）。
- **配置项（缺省回落）**：`autoConclusion=off`（本机 on）、`autoConclusionDailyMax=20`（1–500）、`autoConclusionMaxChars=1200`（200–4000）、`autoConclusionFirstTurn=on`（off 可关闭首轮/继续前文注入）、`autoConclusionFirstTurnMax=1`（0–3）、`conversationSyncStaleSec=30`（5–300）、`conversationSyncBudgetMs=800`（200–3000，单次同步预算，超时提前返回保留已处理项）、`conversationRoots={}`（测试/高级覆盖，`"none"` 或空对象禁用全部 reader）、`autoCaptureTtlDays` 沿用（1–30）。通过 `memory config --apply '{"autoConclusion":"on"}'` 或 GUI 配置页调整；引擎/插件/GUI/参数归一一致。
- **触发点**：hook-bridge（WorkBuddy/Codex，召回前同步 + handoff 注入 + 普通召回过滤）；OpenCode 插件（onPrompt/onContext 前同步 + onContext 追加 handoff + 捕获前剥离 marker + 过滤普通召回）；Pi 扩展（context 前 `conversations sync --if-stale --json`，首轮 `--force`，超时 5000ms，失败计数）；Loomy 插件（messages.transform 前同步，首轮 force，超时 5000ms，过滤普通召回）；CLI/MCP 手动。
- **隐私/限制/回滚**：只本地、无网络；只存最终 assistant 可见文本快照（不存用户全量/工具/推理/系统提示）；日志与 status 不打印正文；测试隔离：`conversationRoots="none"` 或测试模式（`AGENTS.md` 测试/环境）不访问真实路径。Hermes 等无自动宿主用 `memory handoff`/手动 sync。回滚：`memory config --apply '{"autoConclusion":"off"}'`（旧记录按 TTL 过期/`memory cleanup` 清理；显式 handoff 仍可主动调用）。

## 3. MCP 工具

启动：`~/.agent-memory/bin/mcp-server`（Windows 为 `~\.agent-memory\bin\mcp-server.cmd`；stdio，按行 JSON-RPC，零依赖）。
HTTP：`~/.agent-memory/bin/mcp-http --port 8765`（Windows 为 `mcp-http.cmd`；默认只绑本机；绑定非回环地址必须加 `--require-token`）。

工具清单：`memory_search / memory_add / memory_handoff / memory_list / memory_forget / memory_stats / memory_config / memory_digest`（`memory_handoff`：text 1–4000 字符，projectDir 可选，同项目同文本 TTL 内幂等返回已有 id+`deduped:true`，source=mcp；详见 2.1）。

MCP 进程常驻，默认项目目录在启动时确定；多项目共用时在调用参数里传 `projectDir`。
例外：`memory_digest` 固定写默认项目目录（启动时的 `--project`），`filePath` 只能在该目录内。

## 4. 写入规则

1. 默认写**项目域**；只有跨项目稳定事实才 `--scope global`。
2. **半年后仍为真**的用 `--kind fact`：不衰减、不被片段淘汰。
3. 流水（工具日志、临时讨论）留在项目域，别污染全局。
4. 不写 API key、密码、令牌、私钥；引擎会做高置信脱敏，但不要依赖它。
5. 重复写入同一文本会自动去重，可以放心重试。
6. 铁律写法：`--kind fact --scope global --tags iron` 或 `--priority 0`（`rule` / `铁律` 同义），注入 system、每轮在场（历史召回会自动剔除铁律，不会重复）。**1.5.12 B 方案分级注入**：取消轮次闸——P1–P4 每轮都有资格按需相关性召回（相关性 + 优先级排序加权，条数/预算截断；默认只落项目域）；P5/P6 不自动注入。全局只留 P0：`--scope global` 非 P0 写入/改级默认拒绝（需显式 `--allow-global-non-p0` / `allowGlobalNonP0=true`）。注意：Codex/WorkBuddy 等 Hook 通道另有整轮注入门控 `hookInjectEvery`（默认 1=每轮；>1 时只在门控注入轮召回历史）。

## 4.1 记忆分级与蒸馏阶梯（1.4.4 引入，1.4.5 完善）

每条记忆有 `priority` 字段，语义固定：

| 级别 | 含义 | 注入行为 |
|---|---|---|
| **P0 铁律** | 用户明确要求的、任何会话必须遵守的规则 | **无条件置顶注入**，不参与相关度竞争，不被预算挤掉；同项目/全局域生效 |
| P1 规律 | 蒸馏层：项目规律（只落项目域） | 每轮有资格按需相关性召回（无轮次闸；P1 排序系数 1.25） |
| P2 专题 | 蒸馏层：同主题多条要点整合（只落项目域） | 每轮有资格按需相关性召回（无轮次闸；排序系数 1.15） |
| P3 要点 | 蒸馏层：同主题多条明细的概括（只落项目域） | 每轮有资格按需相关性召回（无轮次闸；排序系数 1.08） |
| **P4 明细** | 原始记忆（默认；项目域） | 每轮有资格按需相关性召回（无轮次闸；系数 1.0） |
| P5 摘要+证据 | 轮次摘要 + 证据（不自动注入） | 仅手动检索；过期按 TTL 清理 |
| P6 索引/归档 | 轮次索引/归档；旧 P7–P9 迁此标 legacy-low | 不自动注入；legacy-low 不参与 7 天 TTL 清理 |

- 蒸馏阶梯：`memory ladder`（dry 出计划）→ `memory ladder --apply`（写入 P3/P2/P1）。**1.5.12 B 方案：蒸馏产物（P3/P2/P1）只落项目域，不再自动产全局非 P0**；P1→P0 默认只列候选（`candidatesP0`），人工确认（`--confirm-p0` / GUI 候选确认）才晋升。P0 仍可在 GUI/CLI 编辑、降级、锁定、撤销。**1.5.13 隔离候选**：污染隔离候选不自动生效/不自动删除；表格可恢复候选（进入待确认表，仍需确认/否决/暂缓）、重新隔离、直接晋升 P0（显式 confirm，写 `quarantine-restored` 标签并记审计）；持久恢复名单 `meta:p0:quarantineRestored`；恢复后的候选不随自动晋升通道写 P0。CLI 等价：`memory p0-candidates --quarantine-restore/--quarantine-reisolate <id>`、`--quarantine-promote <id 或 all> --confirm`（缺值/缺 confirm 退出码 2；L0/L1 冲突退出码 3；成功 confirmedBy=user:cli+审计）。
- 一键关联项目文件：`memory associate`（dry）→ `memory associate --apply` —— 无路径项目桶从记录内容推断真实文件夹（路径证据优先，相似度兜底，临时目录/AppData 自动过滤）；GUI「管理项目」有同名按钮。同一文件夹只保留一个项目：路径分配冲突自动并入。
- 明细不会被删除：P4 原文保留，蒸馏产物带 `refs` 指回来源，可追溯。
- 全局铁律示例：走 P0 候选确认（`memory p0-candidates --confirm <id>`）或手动改级 `memory priority <id> 0 --confirm`（CLI/GUI；全局只留 P0，非 P0 全局写入/改级需显式确认参数 `--allow-global-non-p0`/`allowGlobalNonP0=true`；未裁决 L0/L1 冲突退出码 3 不写库；全局条目忽略/恢复启用：`memory disable <id>` / `memory enable <id>`）。
- GUI「记忆」页：优先级徽章（P0–P6）、P0–P6 筛选、行操作「设为铁律 P0 / 降为明细 P4」、「蒸馏阶梯」与唯一入口「全局清单与 P0 候选」合并单表（一张表按类别列区分全局条目/待确认候选/已隔离候选/待裁决冲突；展开多张字段表格：基本信息/评分与隔离/条款清单/冲突汇总与判定口径/冲突对象/来源引用/前→后/操作与 CLI；冲突行为冲突基本信息/冲突方对比/A、B 条款清单/操作与 CLI 表；全部展开/折叠）；全局条目可升 P0、降级（P4/P5/P6，默认 P6；旧铁律降 P5+ 不再每轮注入）、忽略（停用可恢复）、恢复启用、删除（自动部分备份+二次确认+审计），旧铁律标“仍每轮生效”；待确认候选可确认晋升/合并/替换 P0、否决、暂缓 7 天、并存、重新隔离（已从隔离恢复）；隔离候选可恢复候选/重新隔离/直接晋升 P0（显式二次确认+审计）；冲突行可保留 A/保留 B/合并/暂缓/否决 B；所有写操作二次确认，取消后自动恢复合并单表。

## 5. Web GUI

- 默认地址：`http://127.0.0.1:8784`，只允许回环地址；远程访问请用 HTTP MCP + token。
- **GUI 鉴权（1.4.7）**：本机回环默认免凭据，`http://127.0.0.1:8784` 直接可用；需要凭据时显式 `--auth`。旧 fragment 链接仍兼容，`http.token` 只给 CLI/MCP。
- **autoGui**：默认开启；OpenCode 插件启动时自动拉起 GUI，不需要手动运行 `start-gui.cmd`。
- **单例守护（1.4.1）**：启动前探测目标端口是否已有健康的 agent-memory GUI，存在则本次启动直接退出（exit 0）；autoGui 不再按会话堆积多端口常驻进程。
- 关闭：`memory config --apply '{"autoGui":false}'`，重启宿主后不再启动；手动启动也会返回 403。
- 手动启动：共享运行时下的 `start-gui.cmd`。
- 页面：项目/全局切换、项目目录输入、记忆表格（搜索/筛选/全选/反选/编辑/停用启用/删除）、Skill 卡片（添加/编辑/停用启用/删除）、参数表单、自检、日志。
- 默认「全部项目」；每条记忆显示 source agent（旧数据 legacy）；左侧菜单按当前页高亮。
- 「全部项目」可直接编辑/删除/停用/移动其他项目的记忆；已停用记录也会显示，可重新启用。
- 项目名称默认「日期 · 文件夹」，可设置别名；「管理项目」支持编辑/移动记忆。
- 表格固定高度滚动 + 页码；支持多选后批量停用/启用/删除/移动到项目。

## 6. 注入方式

- **铁律（全部宿主）**：P0 记忆无条件置顶（`- [铁律]` 行），排在普通召回之前；宿主机只注入全局铁律 + 本项目铁律，其他项目的铁律不跨项目泄漏。
- **OpenCode**：原生插件的 `context` 钩子（每轮自动注入，条数/字符数读 `contextMaxItems` / `contextBudget`，记忆块只追加到本轮最新一条 user 消息末尾、不回改历史，system 保持稳定）；P0 铁律注入 `event.system`（宿主不提供 system 时才回退到用户消息前缀），明确覆盖内部推理；历史召回自动过滤铁律，不会重复注入。

## 7. 升级规范与自检（1.4.8 整改起）

- 任何升级先读根目录 `UPGRADE-SPEC.md`（U-01～U-31），按阶段 0→6 执行；未通过不得称“全绿”。
- 自检四件套：`node tools\check-plan-tests.mjs`、`node tools\check-test-coverage.mjs`、`node tools\check-doc-numbers.mjs`、`node tools\check-progress.mjs`；三方一致性：`node tools\full-consistency.mjs <解压目录> <zip哈希>`。
- 当前基线：全量 **74/74**、harness **124/124**、PLAN `tests=74 rows=87 missing=none`；`tests/non-regression.json` 登记未进回归的 13 个测试及理由。
- 代理补丁已移除（决策 D1）；仍使用本地 provider 的机器从 `archive/proxy-branch/` 自取。
- **变更门禁（强制）**：任何更改/升级/修订/删除，改动前跑 `node tools\change-gate.mjs --quick`，完成后跑 `--full`；安装器内部自动执行 quick 与 `--post-install`，失败即中止。
- **Pi**：原生 extension 用 `before_agent_start` 把 P0 注入 system；`context` 只做低频历史召回；`--mode rpc` 或普通 `pi -p` 均走同一扩展。
- **Codex / WorkBuddy**：安装器写入 `UserPromptSubmit` hook，指向稳定启动器 `~/.agent-memory/bin/hook-launcher.mjs`；启动器按 `runtime.json` 解析当前运行时。首轮注入，之后按 `hookInjectEvery`（默认 8）低频注入，铁律每轮注入。
- **Loomy**：V1 适配器用 `experimental.chat.system.transform` 把 P0 注入 system；消息 transform 只做低频历史召回；Hermes 无 prompt hook，只能走 MCP/CLI/skill，不自动注入。
- **Pi**：原生 extension 的 `before_agent_start` 自动召回，同时提供 MCP 7 个工具；extension 读取 `agents.pi` 参数。
- **Loomy**：通过 MCP（stdio，便携入口 `~/.agent-memory/bin/mcp-server.cmd`，7 个工具）接入；1.4.0 起不再使用 V1 适配插件与 sidecar 注入。自动注入由 Loomy 自带 memory 并行提供，与本库互补。
- **Hermes / 其他 MCP 客户端**：`memory digest` 把 top-N 记忆写进项目根 `MEMORY.md` 的标记块，并在 `AGENTS.md` / `SOUL.md` 加一行“任务开始先读 MEMORY.md”；或直接接 MCP stdio/HTTP。

## 7. Hermes 与 Hindsight

Hermes 的 Hindsight bank **不固定**，禁止假设 `hermes_memory`：

```sh
{hermes-home}/agent-memory/memory import --source hindsight --list-banks
{hermes-home}/agent-memory/memory import --source hindsight --bank {确认后的 id} --dry-run
{hermes-home}/agent-memory/memory import --source hindsight --bank {确认后的 id}
```

只有 1 个 bank 也要确认（`--bank` 或 `--yes`）；多个必须显式指定。地址和 bank 会自动从 `{hermes-home}/hindsight/config.json` 或 `config.yaml` 读取。

## 8. 参数与调优

引擎默认：`isolate`（true；OpenCode 插件读取，CLI/MCP 始终按项目隔离）/ `hotWindow`（5000）/ `factMax`（2000）/ `globalMax`（4）/ `globalPriorityMax`（0；默认 0=只共享 P0，可显式设 4 恢复旧行为）/
`globalWeight`（0.85）/ `halfLifeDays`（14）/ `contextBudget`（1500）/ `contextMaxItems`（5）/
`rulesBudget`（600，铁律最多占注入预算 40–50%，总预算不增加）/
`hookInjectEvery`（1，默认每轮注入历史召回；>1 为整轮低频门控，仅 Codex/WorkBuddy Hook 通道，与优先级无关）/
`autoCapture`（prompt，默认记录 ≥20 字提问到项目域 P4 ephemeral 7 天 + auto-capture 标签；off=关闭；all=短提问也记）/ `autoCaptureTtlDays`（7，自动捕获临时笔记有效期天数，可配 1–30；调大后本地库/备份留存更久；仅影响新记录）/ `autoCaptureDailyMax`（30，每项目每日自动捕获上限）/
`cacheTtlMs`（45000）/ `trimBatch`（32）/ `redact`（balanced）/ `suggestRepeats`（true）/
`habitMin`（3）/ `autoGui`（true，插件自动启动 Web GUI）。

**安装器默认应用 cache profile**：`contextBudget=1000`、`contextMaxItems=1`、`suggestRepeats=false`、`globalMax=2`；`trimBatch` 按 CPU 16/32/64。分档：

```sh
memory tune --profile cache       # 1000 / 1 / false（安装默认）
memory tune --profile balanced    # 1500 / 2 / true（≤4GB 时 1000）
memory tune --profile quality     # 3000 / 4 / true
memory tune --profile cache --agent pi --apply
memory config --agent pi --json
memory config --agent pi --clear
```

生效顺序：默认 < 宿主 options < 全局 < `agents.<name>`。OpenCode 读 `opencode`，Codex/WorkBuddy hook 读宿主名，Pi 扩展读 `pi`。

`cache-audit` 统一按 `cache_read/(input+cache_read)`，数据源：

- OpenCode：`opencode.db` 的 `session_message.data.tokens.cache`
- Codex：`~/.codex/sessions/**/rollout-*.jsonl` 的 `token_usage_record`
- WorkBuddy：`~/.workbuddy/projects/**/*.jsonl` 的 `providerData.rawUsage`
- Pi：`~/.pi/agent/sessions/**/*.jsonl` 的 `message.usage.cacheRead`
- Loomy：`C:\Users\Public\Loomy\*\share\opencode\opencode.db` 的 `message` 表（OpenCode 1.x 新结构）

判定按 1.4.7 动态 target：`1 − (Δ_user + Δ_plugin)/P − 0.5pp`，按 `agent × 档位 × Δ` 计算；覆盖优先，固定 98.5% 只作历史基线。`steady` 排除会话首轮、>60s 间隔、单次新增 >2000 token 的大块内容；prompt ≥12k 且样本 ≥10 时用 `long12k`。

```sh
memory cache-audit --agent all --limit 300
memory cache-audit --agent pi --since 24h
memory cache-audit --agent workbuddy --json
```

## 9. 备份与自愈

```sh
memory backup                 # 日备份（跨天自动触发；周日周备份、每月 1 号月备份）
memory backup --list
memory restore --file {归档}   # 默认 dry-run
memory restore --file {归档} --yes
memory doctor                 # 体检
memory doctor --fix           # 重建窗口/计数、清孤儿向量
memory recover --yes          # 从最新备份恢复
```

## 10. 排障

- alm-mcp-v1 v1.5 准入/票据/测试通道（2026-12-21）：`memory mcp validate/admit/tools/ticket/pause/resume/upgrade`、`test-token/test/reconcile/revalidate/ops`；`GET /api/mcp-plugins/capabilities` 握手（`standardVersion:"1.5"`/`productVersion:"1.5.14"`/`standardFeatures` 含 `standard-compliance-admission`/`features.pauseResume`/`apiTestChannel`）；`official` 改为标准合规自动准入：校验通过即自动签发 HMAC 票据（`admissionBasis:"standard-compliance"`），L0–L2 自动、L3 仍显式确认；allowlist 仅可选信任提示、不再阻断；`validate/admit` 默认 `official`，`admit` 对 official L0–L2 无需 `--yes`；清单 `pauseMode`/`pauseLevel` 等 v1.4 字段保持兼容；`legacy_degraded` 仅保证不再派发新任务、在途任务可能丢失；API 测试通道 `api-test-channel` 走一次性 HMAC testToken：`POST /api/mcp-admission/test`、`GET /api/mcp-admission/test/{testId}`（六套件、fail-closed）；票据存 `dataDir/mcp-admissions.json`，审计 `logs/mcp-audit.jsonl`，升级/回滚 journal `logs/mcp-ops.jsonl`；准入阻断退出码 8、确认缺失 7、运行期 9、策略/占用 6；`source-not-allowlisted` 不再产生。
- Rust 回归/自检/版本一致性：`tools/alm-fastcheck/alm-fastcheck.exe`（`selfcheck/consistency/regress/fix/clean/bench`）；自检不通过按实际退出码处理，不用 fix 改历史记录/测试期望。
- Rust 网关/Node 根因治理排障：`/health` 与 `/api/runtime` 看 `nodeGuard{rssMB,heapUsedMB,softMB,hardMB,memoryState,restarts,restartMode,eventLoopLagMs}` 与 `backend.stateAgeMs`（从快照 `computedAt` 起算，>200ms 陈旧、>2000ms 不可达）；`nodeMemoryRestartMode` 默认 `warn-only`（`hard-warn` 只审计 `node.memory.hard`），切 `restart` 前须真机稳态 RSS<512MB 且沙箱硬重启用例通过；`restart-blocked` 为重启风暴只读降级（写 503 `backend-restarting`，读与热快照可用）；换代/取消审计 `node.restart.recovered`/`node.restart.canceled`/`node.restart.pid-restored`，插件跨重启用 `reconcilePlugins` 对账不重拉；`/api/gateway/snapshot` 仅本机直连，经网关访问 404。

| 现象 | 处理 |
|---|---|
| `向量 = off/failed` | 检查共享运行时（`~/.config/agent-local-memory/runtime.json` 的 `path`）下 `models/bge-small-zh-v1.5/` 三件套与 `node_modules/onnxruntime-node`；失败自动退回纯关键词 |
| `stats` 项目 id 不对 | 用 `--project` 指定项目目录 |
| MCP 工具不出现 | 确认启动命令是 `~/.agent-memory/bin/mcp-server`（Windows 为 `mcp-server.cmd`）；手工发一行 `initialize` 应返回 serverInfo |
| 多个 Hindsight bank | 先 `--list-banks`，再 `--bank {id}`；不要猜 |
| 中文乱码 | Windows 终端：`chcp 65001` |
| 记忆疑似丢失 | `memory backup --list` → `memory restore --file {归档} --yes` |
| GUI 打不开 | 确认 `autoGui` 未被关闭；手动跑共享运行时下的 `start-gui.cmd`；只支持本机访问 |
| 端口被占 | MCP 用 `--port` 换端口；GUI 同理 |
