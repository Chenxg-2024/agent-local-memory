# agent-local-memory 1.5.14

> 2026-12-23 更新：包含 Node 守卫恢复、全局规则「GLM 五问三查」与 P0 预算默认 2700；详见 CHANGELOG。

中文 | [English](README.en.md)

**跨项目本地持久记忆与 Skill 管理，面向多个 agent；OpenCode 为主，支持 Pi / WorkBuddy / Codex / Loomy / Hermes；精准召回、P0–P6 记忆分级（Skill 分层另为 0–9）、动态预算与召回、稳定注入并保住前缀缓存。基于 `opencode-local-memory` 原理升级改造。**

它是本机运行的一套记忆与技能基础设施：把对话里的项目约定、事实、偏好、决策和可复用流程保存下来，下次自动召回；把 P0 铁律稳定放进上下文；用 Skill 把重复经验沉淀成可复用能力。

> 当前版本：**1.5.14** · 见 [CHANGELOG.md](CHANGELOG.md)

## 功能特性

### 1.5.14 新增

- **alm-mcp-v1 v1.5 标准合规自动准入与 v1.5.1 勘误（兼容性收紧 + 实现对齐）**：`standardVersion:"1.5"`、`manifest schema:1` 不变；`official` 新准入在标准合规静态校验（H1–H12）通过后自动准入并签发 HMAC 票据（L0–L2 自动，L3 仍需显式 `confirm + confirmL3` 与授权操作者）；`official` 新准入对已声明的 `installer` / `lifecycle.start|stop|pause|resume` 强制 64 位 `sha256` 并与实际脚本原始字节一致；安装脚本必须恰好一个脚本候选 token（支持 `.exe/.ps1/.bat/.cmd/.sh/.py/.js/.mjs/.cjs` 根级或子目录入口，并排除 node/cmd/powershell 等运行时名）；一次性 installer 允许固定非内联参数形态的平台宿主，运行期 lifecycle 继续禁止 shell 包装；`local` 最高 L2 并拒绝 L3 / `skill.manage` / `agents.manage`；legacy 仅显式 `--profile local` 走 `legacy_degraded + carryOverOnly`；`runtimePaths` 未声明时默认 `["config.json","output"]`。
- **通用化与准入稳定性**：去除通用逻辑中的 plugin id 特判（仅保留 plugin-glm 旧版本兼容，版本上限 0.12 或 2027-03-31 起移除）；`computeTreeHash` 仅跳过 `.lock`、`.preseed.json` 与精确 `.lock.<pid>.<rand>.tmp`；run-lock 原子临时文件写入数据目录下 `mcp-plugins/_staging`，清理死 pid 残留并保留活锁与用户文件；准入写闸门仅在票据 HMAC、manifestHash、treeHash 全部通过时自动清除旧遗留 `needsRevalidate` 标记，真实篡改或哈希失配仍保持 needs-revalidate。
- **installer 执行契约**：受控白名单最小环境（系统必需变量 + `AGENT_MEMORY_*` + `AGENT_MEMORY_NODE`/PATH 注入，不继承宿主凭据或其他插件上下文）；安装输出先脱敏再保留尾部 ≤4000 字符；超时终止整个进程树；`--no-run-installer` 写日志/审计诊断标记且不静默执行；安装器失败回滚并映射 CLI exit 5；默认执行 installer 并校验 `runtimePaths` 保留。
- **P0「合并蒸馏」只读预览**：批量操作中的「合并蒸馏」先以 `dryRun` 展示合并后标题、去重合并正文、优先级/类型/标签/作用域、来源 refs 与将删除的旧记录清单；确认后才执行合并删除；取消不写库。
- **参数命名与四类归纳**：GUI 参数页采用既定口径名称（P0 铁律 / P0 预算 / P0 候选 / 优先级 P0–P6 / 类型 / 标签 / 作用域 / 蒸馏阶梯 / 合并蒸馏 / 批量操作等），新增分类筛选、分类列与四类分组（规则与注入 / 记忆整理与蒸馏 / 自动记录与对话结论 / 界面、日志、备份与运行）；P0 预算改为可编辑参数 p0BudgetTokens（默认 2400，范围 200–20000）：CLI 用 memory config --apply 修改，GUI 顶部可编辑卡片/参数配置输入框均可编辑；后端配置 key 兼容不变。
### 1.5.13 新增

- **跨 agent 对话结论共享**（`autoConclusion` 默认 `off`，需显式 `on`）：每轮同步前只读取本机各宿主会话库（OpenCode/Loomy SQLite；Codex/WorkBuddy/Pi JSONL），按项目范围提取每轮最终 assistant 可见文本，裁剪为项目域 P4 临时 `auto-conclusion` 笔记（标签含 `auto-conclusion`/`auto-capture`、TTL 沿用 `autoCaptureTtlDays`、独立每日上限 `autoConclusionDailyMax=20`、最大 `autoConclusionMaxChars=1200`、脱敏）；指纹去重与回声防护；不进入普通自动召回池，仅新会话首轮/继续前文 handoff 块（≤1 条 / ≤400 字符，带未核实提示）或显式 `memory search` / `memory handoff` 可见；`memory conversations sync|status` 与 MCP `memory_handoff`。测试/隔离模式不读真实会话库（`conversationRoots="none"` / `AGENT_MEMORY_TEST`）。
- **开工许可闸门**：`AGENTS.md` 模板（`memory governance init` 生成）+ 全局 P0“任务与方案”铁律 + 内置 Skill 同口径——有副作用的操作前先复述理解与方案/选项、提出阻塞与关键决策疑点、明确征得许可后再动手；`memory governance upgrade` 幂等追加并备份。
- **子项目与目录治理**：`memory governance init --subproject`（子项目三件套 + 父台账指针）、`memory governance classify`（治理/输入/交付/工具角色优先，歧义返回 needsHuman，`--strict` 退出码 4）、`memory governance check`（子项目三件套/指针诊断）、`configVersion=2`（`output` 纳入 roots、显式 bundle 行豁免、`upgrade --migrate-config`）。
- **P0 治理补强（合并单表 + CLI 等价）**：记忆管理页唯一入口「全局清单与 P0 候选」合并单表——一张表按**类别**列区分全局条目 / 待确认候选 / 已隔离候选 / 待裁决冲突；列统一为 展 / ID（独立列）/ 类别 / 优先级 / 主题·标题 / 来源 / 前→后 / 冲突分析 / 状态 / 操作；展开为多张字段表格（基本信息、评分与隔离、条款清单、冲突汇总表与判定口径、冲突对象、来源引用、前→后、操作与 CLI；冲突行为冲突基本信息、冲突方对比、A/B 条款清单、操作与 CLI 表）；支持全部展开/折叠与逐行展开；顶部 CLI 等价命令条（`memory help` 可查）。全局条目可升 P0、降级（P4/P5/P6，默认 P6）、忽略/恢复启用（停用可恢复、不删除）、删除（自动部分备份 + 二次确认 + 审计）；待确认候选可确认/合并/替换 P0、否决、暂缓 7 天、并存、重新隔离（已从隔离恢复）；已隔离候选可恢复候选、直接晋升 P0（`confirm:true` 二次确认 + 审计 + `quarantine-restored` 标签；涉及 L0/L1 冲突只入待裁决队列、不写库不降级）；冲突行可保留 A / 保留 B / 合并 / 暂缓 / 否决 B；所有写操作二次确认，取消后自动恢复合并单表。CLI：`memory p0-candidates --confirm <id 或 all>`、`--quarantine-restore <id>`、`--quarantine-reisolate <id>`、`--quarantine-promote <id 或 all> --confirm`、`--resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject`；`memory disable <id...>` / `memory enable <id...>`；`memory forget <id> --confirm`（缺确认退出码 2 不删；删除前自动生成部分备份；失败不删）；`memory priority <id> 0|1 --confirm`（缺确认退出码 2；未裁决 L0/L1 冲突退出码 3 不写库）。
- **MCP 插件协同协议 v0.4**：`memory mcp capabilities|detect|install [--dry-run]|adopt [--dry-run]|rollback [--dry-run]|probe [--deep]|log`；受管安装（`install.ps1 -Managed`）环境合并防递归、预置接管、`runtimePaths=["config.json","output"]` 跨升级/回滚保留、按 `opId` 保留一份回滚快照、`/health` 身份/ready 校验、`serviceEnabled`/`pausedByUser`/全局开关与 Guardian 探测；官方 zip 资产缺失时阻断，zipball 仅显式 `--allow-zipball` 并标注非官方 digest。
- **统一消费策略与显式 handoff**：普通召回、蒸馏取材与自动结论共用统一资格判断（排除自动捕获过期项、未确认候选、superseded、P5/P6 等）；显式 handoff 记录 `sourceKind=explicit-handoff` 优先归类并受 1–4000 字符 / ≤3000 tokens 上限；P0 候选确认与隔离晋升写入 `confirmedBy`/`confirmedAt` 审计元数据。
- **检索热路径优化**：单次快照刷新、只读 `getSync`、top-N 整体复制与余弦有限化，降低大库检索延迟。
- **2026-12-20 界面与垃圾清理收口**：合并单表进一步精简为 7 个可见列（勾选/展/类别/优先级/内容·标题·ID/状态/操作）与单行摘要；展开详情压缩为 2 张字段表（基本信息/条款与依据；冲突为冲突对比/操作与 CLI 等价命令）；操作按钮统一 80×24（两列网格）、降级改单下拉、状态短标签不遮挡、MCP 卡片自适应不裁切。低价值/无完整语义的蒸馏残渣（`RAW_JSON`/`memoryBlock`/原始会话残留、无完整句蒸馏）在蒸馏/候选/清单路径自动删除或否决并移出计数（含跨项目分片垃圾，有效他项目记忆不跨域删除）；真实库历史垃圾清理前自动备份。`run-all` 并发回归提速（独立沙箱、可调并发、超时串行重试标注）；MCP 探测超时适配 plugin-glm 偶发慢 `/health`（0.9–6.3 秒），避免健康实例被误判。
- **MCP 标准 v1.4 准入、控制面与 API 测试通道**（2026-12-20）：清单 v1.4 全量校验（`profile×tier`、静态规则 H1–H12、shell/secret/path/queue、JCS `manifestHash`/`treeHash`）；allowlist、HMAC 准入票据（`mcp-admissions.json`）、审计哈希链（`logs/mcp-audit.jsonl`）、升级/回滚 journal（`logs/mcp-ops.jsonl`）、吊销与恢复例外；新增 HTTP 路由 `/api/mcp-admission/*`（`validate`/`admit`/`admission`/`tickets`/`tools`/`ticket`/`revoke`/`audit`/`test`/`test/{id}`）与 CLI `memory mcp validate|admit|tools|ticket|pause|resume|upgrade|test-token|test|reconcile|revalidate|ops`，准入阻断/确认缺失/运行期/占用分别使用退出码 8/7/9/6。`GET /api/mcp-plugins/capabilities` 握手返回 `standard`、`standardVersion`、`productVersion`、`features.pauseResume`、`apiTestChannel`；GUI 对 `legacy_degraded`（只保证不再派发新任务，在途任务可能丢失）与 `integrationSuspended` 展示提示，禁用不支持的操作并提供只读详情标签页。一次性 HMAC `testToken` 绑定用途/pluginId/path，API 测试通道仅回环、fail-closed。暂停/恢复使用 Core `desired`/`pausedByUser` 状态机：native B 保持进程与端口，`stop-only` A 使用持久化操作队列，支持 `memory mcp pause|resume <id> --yes` 与 GUI 单按钮状态反馈。
- **Rust 网关与 Node 根因治理**（2026-12-20）：`memory gui` 默认启动 Rust 网关 `tools/alm-gateway/alm-gateway.exe`（参数化 host/port、热快照、SSE 代理、`server=rust`/`executor=rust`）加常驻 Node `--backend-only` 后端；插件生命周期可由 `alm-lifecycle.exe` 执行（Windows 命名 Job Object、互斥量、无控制台窗口）。Node 后端通过 `engine/plugin-snapshot-worker.mjs`（worker_threads，80ms）主动刷新 `/api/gateway/snapshot`（仅本机回环直连；经网关访问返回 404）；网关闭环内单线程 80ms 组合轮询，写后 1 秒加速为 20ms，`x-state-age-ms`/`stateAgeMs` 从 `computedAt` 起算。配置项：`nodeMemorySoftMB=512`、`nodeMemoryHardMB=1024`（范围 128–8192，soft<hard）、`nodeMemCacheMax=4`（1–8，LRU 淘汰前 flush）、`nodeMemoryRestartMode` 默认 `warn-only`（仅审计 `node.memory.hard`，不自动重启；确认环境满足条件后可显式设为 `restart`）。看门狗含 30s 启动宽限、软线审计、硬线排水 10s（新写返回 503 `backend-restarting`，超时 503 并审计 `node.op.aborted`，处理完成后同端口安全换代）、失败重绑（`node.restart.canceled`/`node.restart.pid-restored`）、10 分钟 3 次重启风暴保护（`restart-blocked` 只读降级与 GUI 横幅）、独立子进程迁移 `engine/migrate-worker.mjs`（审计 `node.migrate.worker-*`，重启排水等待在途迁移自然完成）。`/health` 与 `/api/runtime` 暴露 `nodeGuard{rssMB,heapUsedMB,externalMB,arrayBuffersMB,softMB,hardMB,memoryState,restarts,restartMode,migrateWorker,eventLoopLagMs}`；提供 `--bench-sandbox` 只读基准模式。
- **2026-12-21 P0 决策规则与新装首启自动闸门**：新增全局 P0「提请拍板」与内置 P0 技能 `decision-briefing-seven-elements`（需要用户拍板/批准/定范围/接受风险前先加载并输出四句头条 + 七要素 + 五档方案 + 明确推荐 + 不决定影响；禁止只列待定项；验收通过后的非阻塞须知只给默认建议与告知）；开工许可闸门与相关内置技能同步该规则。新装首启自动闸门：仅全新安装且未显式配置 `nodeMemoryRestartMode` 时，首次启动先 `warn-only` 等待 30 秒稳定，再进入 30 秒观察窗；当 RSS 峰值/末值低于 `nodeMemorySoftMB`、事件循环 P95≤50ms、无硬线告警时，先持久化 `restart` 再原子写 `node-auto-gate.json` 并审计 `node.restart.gate-start`/`node.restart.gate-passed`；失败保持 `warn-only` 并最多有限重试 3 次（之后 `failed-terminal`）；升级/既有安装与显式配置优先不受闸门影响；测试钩子仅在 `AGENT_MEMORY_TEST=1` 生效。

### 精准记忆管理与召回

- **项目隔离 + 全局共享**：每个项目一份记忆，跨项目约定和偏好进全局；同一项目下的多个 agent 共用这份数据。
- **P0–P6 记忆分级**：
  - P0 铁律每轮进入 system（全局只留 P0，跨项目共享）；
  - P1–P4 每轮有资格按需相关性召回（无轮次闸，相关性 + 优先级排序加权，预算/条数截断；默认只落项目域）；
  - P5–P6（摘要+证据 / 索引归档）仅手动检索，不自动注入。
- **事实层不衰减**：`kind=fact` 不参与时间衰减、不被片段淘汰。
- **混合召回**：中英文关键词 + 可选本地 ONNX 向量模型 `bge-small-zh-v1.5`；模型缺失时自动退回纯关键词。
- **结构化事实**：解析 `subject / attribute / value / validFrom`，支持版本过滤与一跳实体扩展。
- **精准过滤**：语义相对窗口、实词锚定、寒暄/闲聊意图过滤，减少“语义相近但问的不是同一件事”的误注入。
- **稳定注入**：P0 进 system；P1–P4 动态追加到最新 user 消息末尾，不回改历史，保住前缀缓存。
- **写入与可靠性**：跨进程锁、WAL、快照、日/周/月备份、`memory doctor` 体检与修复。
- **自动写入（1.5.12 P0 第二批默认开启）**：`autoCapture` 默认 `prompt`——OpenCode 插件与 WorkBuddy/Codex hook 把 ≥20 字提问写入项目域 `priority=4`、`ephemeral=true`（TTL 参数 `autoCaptureTtlDays` 默认 **7 天**、可配 **1–30 天**、`auto-capture` 标签、脱敏后），每项目每日上限 `autoCaptureDailyMax=30`；可 `memory config --apply '{"autoCapture":"off"}'` 关闭、`'{"autoCaptureTtlDays":30}'` 延长；不会自动写全局、fact、P0–P3。WorkBuddy/Codex hook 只捕获 prompt（事件缺 cwd 记 `hook.cwd-missing` 并跳过，不回退宿主目录）；OpenCode 插件另捕获工具摘要。提问原文会进本地库与每日备份（默认 ≤7 天、可配到 ≤30 天；备份按 14/8/6 份轮换；敏感项目建议保持默认或关闭）。
- **项目身份统一与绑定**：`engine/project-identity.mjs` 供 CLI / OpenCode 插件 / hook / GUI 共用；根标记含 `.alm-project.json`（只写项目名，不写 id）。新项目写入自动登记；已有项目可 `memory projects bind --path <项目根>` 绑定（子目录统一归同一项目），`unbind` 解除，`export`/`import` 快照回滚，`lookup` 查看旧桶；宽泛目录（盘符根/home/Temp 等）不可绑定。读取不写登记；未绑定子目录不继承上级项目记忆，只提示。

### Skill 管理

- Skill 库：全局/项目级；P0–P9 优先级；按需召回，GUI 卡片展示。
- 生命周期：`memory skill list | install | set-priority | disable | enable | index`。
- 跨宿主同步：启用中的 skill 自动同步到已接入宿主；停用后归档，宿主不再加载。
- 插件 skill 自动纳入：安装 MCP 插件时加入全局 skill 库并同步宿主。
- 经验蒸馏：从记忆里提取规则生成 skill 草稿；P1 → P0 必须人工确认。

### MCP 插件管理

- 安装本地插件目录或 ZIP：`memory mcp install <目录或ZIP> --agents opencode --yes`。
- 从 GitHub 获取最新版：`memory mcp latest --repo Chenxg-2024/plugin-glm`；GUI 里点“获取 GitHub 最新版”。
- 下载不等于可运行：安装会解压、校验、写宿主配置/profile/skill；是否运行插件安装器取决于所选宿主与确认项。

### MCP 工具与治理

- MCP 工具（由 plugin-glm 插件提供）：`glm_wait(timeoutSec)` 用于等待任务结果，`timeoutSec` 控制单次等待上限；`glm_status` 查询登录、页面与任务状态。
- 一致性检查：`memory governance consistency` 校验 README、命令与工具签名是否一致。

## 数据怎么算、怎么看

### 召回准确率（KPI）

它衡量什么：注入的内容到底有没有用。

公式：

```text
准确率 = 0.7 × 注入精度 + 0.2 × recall@5 + 0.1 × 无关查询正确率
```

- 注入精度：注入条目中与用户意图相关的比例；
- recall@5：应召回条目进入 top5 的比例；
- 无关查询正确率：寒暄、闲聊、跨领域查询不注入的比例；
- 目标：**≥ 99.5%**。

在哪看：

```bash
node tests/recall-accuracy-synth.mjs deepseek
node tests/recall-accuracy-synth.mjs qwen
```

### 缓存命中率（观测指标）

它衡量什么：注入之后是否保住了 provider 的前缀缓存。

公式：

```text
cache_read / (input + cache_read)
target = 1 − (Δ_user + Δ_plugin) / P − 0.5pp
```

`target` 随 `agent × 上下文档位 × Δ` 动态计算；看当前命中率和是否正常：

```bash
memory cache-standard --agent all
```

### 查看当前数据状态

```bash
memory stats --json     # 分域计数、向量状态（idle/loading/ready/failed）、参数、数据路径
memory cache-standard --agent all
memory doctor
```

## 快速开始

### 安装

Windows：

```powershell
# 解压安装包后进入目录
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Target opencode -Yes

# 其它宿主
.\install.ps1 -Target pi -Yes
.\install.ps1 -Target workbuddy -Yes
.\install.ps1 -Target codex -Yes
```

Linux / macOS：

```bash
sh ./install.sh --yes
```

安装器会备份旧运行时、执行交付检查，并保留 `~/.agent-memory` 中已有记忆。

### 跑起来并看到数据

```text
memory --version
memory stats
memory add "修复前先跑测试" --kind fact --scope project --priority 2 --q1 --q2 --q3
memory search "修复前先跑测试"
memory gui                # Web 界面，默认 127.0.0.1:8784
memory cache-standard --agent all
```

`--q1 --q2 --q3` 是写入前三问；P0/P1 不能通过 `memory add` 直接写入，需走 P0 候选确认流程（`memory p0-candidates --confirm <id 或 all>`）；改级到 P0/P1 用 `memory priority <id> 0|1 --confirm`；删除用 `memory forget <id> --confirm`（删除前自动生成部分备份）。最后一条命令会列出各宿主/上下文的缓存命中率；`memory stats --json` 可看到记忆计数与向量状态。

## 宿主接入

| 宿主 | 接入方式 | 自动召回 |
|---|---|---|
| OpenCode | 原生插件 + `memory` 工具 + context hook | 每次请求前 |
| Pi | 原生 extension | 每轮注入 + 自动写入 |
| WorkBuddy | `UserPromptSubmit` hook | 首轮 + 低频注入 |
| Codex | `UserPromptSubmit` hook | 首轮 + 低频注入 |

各宿主共用同一份本地记忆与 Skill 数据。

## 实现要点

- Node.js **>= 22.5.0**；Windows 安装器优先用系统 Node，包内自带 Node 兜底。
- 数据目录 `~/.agent-memory`：`memory.shard/`（records、facts、meta.json、state.json、wal）+ `backups/` + `logs/` + 跨进程锁；日志在 `~/.agent-memory/logs`，审计/清理/WAL 受保护。
- 注入预算动态公式：

```text
budget = clamp(P × ratio(mode) × modelFactor × agentFactor, floor, cap)
```

- `ratio(mode)`：directive 0.6% / recall 0.4% / chat 0；
- `modelFactor`：deepseek 1.0 / qwen 0.7；
- `agentFactor`：opencode 1.0 / codex 0.9 / workbuddy 0.9 / pi 0.8。

## 完整命令索引（与 CLI / PLAN / SKILL 对齐）

- 记忆与候选：`memory remember`、`memory p1-candidates`、`memory capture`、`memory add`、`memory search`、`memory import`、`memory p0-candidates [--json | --confirm <id 或 all> | --reject <id> | --undo-reject <id> | --defer <id> | --merge <idA>,<idB> | --coexist <id> | --resolve <A>,<B> --keep keep-a|keep-b|merge|defer|reject | --quarantine-restore/--quarantine-reisolate <id> | --quarantine-promote <id 或 all> --confirm]`、`memory conflicts`、`memory priority <id> <0-6> [--confirm] [--allow-global-non-p0]`、`memory disable <id...>`、`memory enable <id...>`、`memory forget <id> --confirm`。
- 项目与蒸馏：`memory projects stats|repair|assign|bind|unbind|export|import|lookup`、`memory distill`、`memory distill auto --apply [--p5-only]`、`memory conversations sync|status`、`memory handoff`、`memory ladder [--apply]`。
- 质量与治理：`memory verify`、`memory cleanup [--dry-run]`、`memory capture cleanup [--dry-run]`、`memory grill`、`memory p0-bootstrap`、`memory rollback --list | --to <runtime-*>`。
- 台账与治理：`memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive`；`memory governance init [--subproject] | classify | check | consistency | upgrade`；治理可复用开关见 `governance.json`。
- MCP：`memory mcp list|detect|latest|install|adopt|enable|disable|autostart|start|stop|uninstall|capabilities|probe|log|rollback`；`memory mcp install --github Chenxg-2024/plugin-glm --agents opencode --yes`。

## 开发

普通用户请用 Release 安装包，不需要 npm。以下只用于源码开发/测试：

```bash
npm install                # 安装可选向量依赖 onnxruntime-node
node tests/run-all.mjs --no-log

# 只跑纯关键词测试、不装向量依赖：
npm install --omit=optional
```

测试在沙箱目录运行，不触碰真实记忆库。见 [CONTRIBUTING.md](CONTRIBUTING.md) 与 [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md)。

## 安全与许可

- 请按 [SECURITY.md](SECURITY.md) 私下报告漏洞；不要为可利用漏洞开公开 issue。
- MIT — 见 [LICENSE](LICENSE)。
