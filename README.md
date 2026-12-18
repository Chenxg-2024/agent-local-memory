# agent-local-memory 1.5.12

中文 | [English](README.en.md)

**跨项目本地持久记忆与 Skill 管理，面向多个 agent；OpenCode 为主，支持 Pi / WorkBuddy / Codex；精准召回、P0–P6 记忆分级（Skill 分层另为 0–9）、动态预算与召回、稳定注入并保住前缀缓存。基于 `opencode-local-memory` 原理升级改造。**

它是本机运行的一套记忆与技能基础设施：把对话里的项目约定、事实、偏好、决策和可复用流程保存下来，下次自动召回；把 P0 铁律稳定放进上下文；用 Skill 把重复经验沉淀成可复用能力。

> 当前版本：**1.5.12** · 见 [CHANGELOG.md](CHANGELOG.md)

## 功能特性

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
memory add "修复前先跑测试" --kind fact --scope global --priority 2 --q1 --q2 --q3
memory search "修复前先跑测试"
memory gui                # Web 界面，默认 127.0.0.1:8784
memory cache-standard --agent all
```

`--q1 --q2 --q3` 是写入前三问；P0/P1 不能通过 `memory add` 直接写入，需走 P0 候选确认流程。最后一条命令会列出各宿主/上下文的缓存命中率；`memory stats --json` 可看到记忆计数与向量状态。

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

- 记忆与候选：`memory remember`、`memory p1-candidates`、`memory capture`、`memory add`、`memory search`、`memory import`。
- 项目与蒸馏：`memory projects stats|repair|assign|bind|unbind|export|import|lookup`、`memory distill`、`memory distill auto --apply [--p5-only]`。
- 质量与治理：`memory verify`、`memory cleanup [--dry-run]`、`memory capture cleanup [--dry-run]`、`memory grill`、`memory p0-bootstrap`、`memory rollback --list | --to <runtime-*>`。
- 台账与治理：`memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive`；`memory governance ... --adopt --no-coverage`；治理可复用开关见 `governance.json`。
- MCP：`memory mcp list|detect|latest|install|adopt|enable|disable|autostart|start|stop|uninstall`；`memory mcp install --github Chenxg-2024/plugin-glm --agents opencode --yes`。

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
