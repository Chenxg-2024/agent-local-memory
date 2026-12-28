# agent-local-memory 1.6.0（v7 统一记忆分层版）

作者：Ansel Chen

中文 | [English](README.en.md)

**跨项目本地持久记忆与 Skill 管理，面向多个 agent；OpenCode 为主，支持 Pi / WorkBuddy / Codex；精准召回、v7 统一记忆分层（R0 全局铁律 / R1 项目铁律 / M 项目记忆 / T 场景策略 / H 用户画像 / G 治理与蒸馏 / A 原始归档；旧 P0–P6 仅作兼容别名；Skill 分层另为 0–9）、动态预算与召回、稳定注入并保住前缀缓存。基于 `opencode-local-memory` 原理升级改造。**

它是本机运行的一套记忆与技能基础设施：把对话里的项目约定、事实、偏好、决策和可复用流程保存下来，下次自动召回；把 R0/R1 铁律稳定放进上下文；用 Skill 把重复经验沉淀成可复用能力。

> 当前版本：**1.6.0**（releaseLabel `1.6.0`） · 见 [CHANGELOG.md](CHANGELOG.md)
>
> 2026-12-26 更新（1.6.0）：记忆分层官方术语统一为 **R0 全局铁律 / R1 项目铁律 / M 项目记忆 / T 场景策略 / H 用户画像 / G 治理与蒸馏 / A 原始归档**（旧 P0–P6 仅作兼容别名：P0→R0/R1、P1 已确认项目铁律→R1（候选/全局域→G）、P2–P3→G、P4→M、P5–P6→A）；GUI/CLI/查询函数统一使用分层与条件查询（`--layer`、`--condition "layer=R0,kind=fact,status=active"`、`/api/memories?layer=…&condition=…`）；清理过期/污染/自动工具片段等无效历史记忆与临时文件；版本升级 1.6.0，运行时随安装脚本升级到 1.6.0 并以 `install-postcheck` 核对三处 `runtime.json` 与 `/health`。v7 为并行引擎：旧引擎默认路径未切换，通过 `memory v7 …`、`/v7` 控制台或显式 `v7Bridge` 使用，`checkpoint`/`rollback` 可回滚。
>
> 2026-12-25 更新（1.5.14-fixed r3）：升级必检清单升 U2（U-35 GUI 进程收敛、U-36 安装器真实回归与失败注入、U-37 安装后状态一致性、U-38 脚本静态规则、U-39 Linux 条件项、U-40 数据备份/WAL 日志恢复）；修复 GUI 后端孤儿进程泄漏（`gui --restart` 分开终止 pid/backendPid 并按同一 dataRoot 收敛孤儿后端；安装器回收 `backendPid`+同 dataRoot 孤儿）；新增 `gui-process-check`、`install-postcheck`、`check-static-rules` 检测脚本并接入门禁；修复 PS5.1 写配置带 BOM 的 5 处遗留。
>
> 2026-12-25 更新（1.5.14-fixed r2）：新增 Windows 主菜单入口 `install.cmd`（安装/升级、修复/补装、状态检查、卸载、退出）；手动与 `-Yes`/非交互默认目标统一为 OpenCode；修复安装器 10 项缺口（完整回滚、宿主清理后移、Codex 旧 MCP 受控、GUI PID 身份校验、占用判断、Pi/Loomy/Codex 预检、releaseLabel 贯通、完整性校验分级、静态变量门禁、真实安装回归）；运行时与安装包已重建。

## 功能特性

### 1.6.0 统一记忆分层与查询条件（2026-12-26）

- **官方分层（唯一口径）**：`R0 全局铁律`（全局无条件注入，预装/人工/治理候选人工验收）、`R1 项目铁律`（旧 P1 已确认项目铁律归此层；分类口径，不改变注入行为；候选/全局域归 G）、`M 项目记忆`（项目约定/事实/决策/口径，长期保留无 30 天 TTL）、`T 场景策略`、`H 用户画像`、`G 治理与蒸馏`（蒸馏产物/候选/巡检/冲突）、`A 原始归档`（原始事件/摘要证据/索引）。
- **真实库分层快照（清理完成时 1341 条）**：R0 6 / R1 3 / M 1315 / T 0 / H 0 / G 15 / A 2（按 v7 `layerOfRecord` 统计；R0 只含 priority 0 全局铁律，旧 P1 已确认项目铁律 3 条入 R1、全局域旧 P1 1 条与 P2/P3 入 G；R1 为分类口径，不改变注入行为；回执更新时活跃库 1612 条，新增 271 条为清理后 OpenCode 插件自动捕获的工具摘要，非手动内容）。`T 场景策略`、`H 用户画像` 本轮仅统一术语、查询与条件层识别，暂无专用写入入口（写入仍由现有 kind/scope 机制；显式 `layer` 字段的记录可被查询识别）。
- **CLI 查询**：`memory list --layer R0|R1|M|T|H|G|A`、`memory search "关键词" --layer …`、`--condition "layer=R0,scope=global,kind=fact,tag=…,status=active"`、`memory stats` 输出分层分布；旧 `--priority` 只作兼容别名（P0→R0/R1、P1 已确认项目铁律→R1、P1 候选/全局域→G、P2–P3→G、P4→M、P5–P6→A）。条件键：`layer,scope,kind,tag`（多值用 `+`）、`status,title`；未知键或非法值明确报错（CLI 退出码 2；API 400 `invalid-condition`），不静默放宽。
- **GUI**：列表/详情徽章、筛选下拉（分层）、条件输入（`layer=R0,kind=fact,status=active`）、批量操作与提示统一使用 v7 分层术语；`/api/memories?layer=…&condition=…` 返回 `layer`/`layerLabel`，`/api/stats` 返回 `layers` 分层计数；无效分层返回 400 `invalid-layer`。
- **真实库清理（2026-12-26）**：清理前备份 `backups/daily/2026-12-26.tgz` 与 `backups/pre-cleanup-20261226021314`，并固定归档 `history/archive/cleanup-20261226/`（不轮转）；删除 11500 条（过期 21、污染 414、自动工具片段 11000、带自动标记的无语义 note 65），另从备份恢复手动/无来源记录 139 条（无自动标记 note 22 + user/fact pollution 手动/无来源 61 + note pollution 无来源 56，核验 139/139 在库），清理完成快照 1341 条；逐条 ID/规则/交叉表见 `output/cleanup-real-store-20261226-deleted-audit.json`，清理回执 `output/cleanup-real-store-20261226.json`。
- **旧 P0–P6 兼容**：只作为查询/迁移别名解析，不再作为界面叫法与分类；历史版本更新记录中的旧称保留用于追溯。

### 1.5.14-fixed r3 必检清单与进程收敛（2026-12-25）

- **升级必检清单 U2**：`docs/UPGRADE-SPEC.md` 新增 U-35～U-40、执行范围分类与“Windows 交付通过 / 条件项未验证”口径（U-39 Linux 为条件项，U-16/U-26 为周期观察项）；其余文档只引用不复制。
- **GUI 进程收敛（修复孤儿后端泄漏）**：`memory gui --restart` 分别终止旧 gateway 与其 backend，并回收同一 dataRoot 的孤儿 `--backend-only` 后端；安装器升级时同样回收旧 `backendPid` 与同 dataRoot 孤儿（按命令行身份匹配，不按进程名杀 node）；测试结束自动清扫沙箱后端。实测清理 23 个陈旧后端后 `gui-process-check` 通过（当前仅 1 个后端）。
- **检测脚本**：`node tools/gui-process-check.mjs`（U-35，含 `--clean-orphans [--apply]`）、`node tools/install-postcheck.mjs`（U-37）、`node tools/check-static-rules.mjs`（U-38：PS5.1 禁 BOM 写配置、Ask-CloseHost 条件、门禁全量参数），分别接入 `change-gate`／重装后验收。
- **安装器补强**：`install-r2` 增“回滚后旧运行时仍可启动（mock `/health`）”“`-WizardDefaults` 默认路径真实安装”“菜单输入 5 退出”；并修复 `install.ps1`/`uninstall.ps1` 中 5 处 `Set-Content -Encoding UTF8`（PS5.1 带 BOM）为 UTF-8 无 BOM。

### 1.5.14-fixed r2 安装器加固（2026-12-25）

- **完整菜单入口**：Windows 双击或运行 `install.cmd` 打开主菜单：1 安装/升级、2 修复/补装、3 状态检查（只读）、4 卸载、5 退出；也支持 `install.cmd /help`、`install.cmd /status`。选择宿主时 1 = OpenCode（默认）、2 Codex、3 WorkBuddy、4 Pi、5 Loomy、6 Hermes、7 全部检测到的宿主；不选或 `-Yes`/非交互时默认 OpenCode。
- **安装更稳、可回滚**：升级前备份覆盖代码目录、根文件与 `runtime\node-run.cmd`/`system-node.json`；复制或校验阶段失败自动完整回滚并清除本次新增文件，宿主插件/配置保持原样；WAL 数据校验失败时保留新包并写 `install-state.json` 供修复后重试。
- **配置预检**：安装前只读检查 Codex `hooks.json`、WorkBuddy `settings.json`、Pi `mcp.json`、Loomy `opencode.json`（`-WithMcp` 时另查 Codex `config.toml` 可读）；JSON 损坏即中止且不写盘（`-DryRun` 同样预检）。
- **安全与分级**：终止旧 GUI 前按命令行确认 PID 身份，读不到命令行宁可不杀；共享运行时位于 OpenCode 插件目录时，安装其他宿主也会检查 OpenCode 占用；“停用旧版本”选择同时控制旧插件/旧 skill 与 Codex 旧 MCP；关键文件哈希/清单缺失硬失败，包外旧文件仅告警。
- **版本标识**：安装包、运行时 `runtime.json`、`~/.config/agent-local-memory/runtime.json` 与 `~/.agent-memory/runtime.json`（两处指针同批刷新）、`install-state.json`、横幅写入 `releaseLabel=1.5.14-fixed-r2`（同时保留 `version=1.5.14`）；GUI `/health` 与 WorkBuddy `plugin.json` 的 `version` 仍为 `1.5.14`。

### 1.5.14 新增

- **alm-mcp-v1 v1.5 标准合规自动准入（2026-12-21）**：发布 `alm-mcp-v1 v1.5`（`standardVersion:"1.5"`、manifest `schema:1` 不变、产品 1.5.14）；`official` 准入改为“标准合规校验通过即自动准入并自动签发 HMAC 票据”，L0–L2 自动准入、L3 高权限仍显式确认；allowlist 降为可选信任提示、不再阻断合规插件，`source-not-allowlisted` 不再产生；CLI `memory mcp validate/admit` 默认 official 标准合规，HTTP `/api/mcp-plugins/admit` 对 L0–L2 自动准入；插件侧接口/命令沿用 v1.4，无需改动清单或新增接口；plugin-glm 0.11.1 可按新标准自动合规校验与受管升级。
- **ALM 全局规则「GLM 五问三查」（2026-12-23）**：全局 P0 第 7 条（`BASELINE_P0` v3）+ builtin P0 skill `glm-five-whys-three-checks`；触发词 `GLM 五问三查` / `五问三查` / `GLM 评审`（方案/决策场景；普通 plugin-glm 状态查询不触发）。命中后：先用 Spec Kit 写 spec/plan/tasks，再提交 GLM 反方评审；对每个决策、方案连续追问 5 个 Why 追到根因，并逐项回答“还能优化吗/其他更好方法吗/会造成冲突吗”；评审通过前不实施，不通过修改后再送，漏项不算通过。`memory skill register-builtins` + `memory skill sync --force` 同步 opencode/workbuddy/codex/pi/hermes/loomy 全部宿主；真实全局 P0 新增第 7 条并备份；`p0-baseline` 版本 v3 支持 v2 状态升级补入新增键。
- **Node 后端内存守卫自锁修复与阈值校准（2026-12-23）**：默认预算由 512/1024MB 校准为 `nodeMemorySoftMB=1024`、`nodeMemoryHardMB=2048`（128–8192，soft<hard 夹取；`nodeMemoryRestartMode=restart` 为显式配置而非 autoGate 所致）；`restart-blocked` 只读降级新增受控恢复路径：GUI 横幅“解除只读并重启后端”按钮与 `POST /api/node-guard/recover`（须经 Host/Origin/token 既有鉴权；仅 blocked 时可用；校验 128–8192 整数、`hard > soft` 且 `hard > 当前 RSS`，非法 400 `invalid-budget` 保持只读并审计 `recovery-rejected`；并发恢复/重启 409 `recovery-in-flight` 单飞锁；合法先持久化阈值并返回 202 `node-guard-recovering`，保持 blocked 强制同端口安全换代且把新阈值传给子进程，仅在新后端 `/health` 就绪后清空风暴历史并解除 blocked，审计 `node.restart.recovery-requested` → `draining(reason=guard-recover)` → `recovery-committed` → `recovered`；失败/取消保持 blocked、保留历史并审计 `recovery-failed`）；降级期间 ALM GUI/HTTP 普通写类 `/api` 请求仍 503（直连 CLI/宿主路径不受此 HTTP 闸门拦截），恢复后才重新可用。详见 `docs/BLUEPRINT.md` `#node-guard-recovery`、`docs/REVIEW-1.5.14.md` 与 `tests/node-governance.mjs`。

### 1.5.13 治理与跨 agent 对话结论（新增）

- **跨 agent 对话结论共享**（`autoConclusion` 代码/安装包默认 `off`，本机用户批准显式 `on`）：每轮入口在召回前只读本机各宿主会话库（OpenCode/Loomy sqlite；Codex/WorkBuddy/Pi JSONL），按项目两段式窗口筛当前项目会话，提取每轮最终 assistant 可见文本，裁剪为项目域 M 项目记忆层（旧 priority 4）临时 `auto-conclusion` 笔记（标签 `auto-conclusion,auto-capture`、TTL 沿用 `autoCaptureTtlDays`、独立每日上限 `autoConclusionDailyMax=20`、裁剪 `autoConclusionMaxChars=1200`、脱敏/`checkAutoCapture`）；指纹去重+`origin.influencedBy/viaHandoff` 防回声；普通自动召回池隔离，只通过新会话首轮/继续前文 handoff 块（≤1条/≤400字符，未核实提示+marker）或显式 `memory search` 可见；`memory conversations sync|status`、`memory handoff` CLI 与 `memory_handoff` MCP 兜底；测试隔离不读真实库。
- **开工许可闸门**（AGENTS.md 模板/`governance init`+全局 P0“任务与方案”铁律+三份 Skill 同口径）：任何有副作用操作前①复述理解+方案/选项（写 docs/progress 不算动手）→②提 P0 阻塞/A 类（关键决策/范围类）疑问→③明确问“是否开始动手”，收到明确许可才执行；“你明白我的意思了吗/你是否能够更改和理解/你看看这个源码/能否修改”等探讨确认问句、祈使式需求描述不算许可；否定/条件/转述指向动手或外部事件不算（指向不要再问/自身无疑问算）；看语气对象而非关键词；锁定自动行为清单不豁免 P0/记忆写入三问。`upgrade` 幂等追加并备份。
- **六目录唯一口径与子项目独立治理**：`docs/`=治理与评审留痕；`output/`=我方成果/交付件（≠可公开，敏感成果标内部/禁外发）；`programfiles/`=外部原始输入+独立子项目默认挂载 `programfiles/<slug>/`；`scripts/`工具、`history/`旧版、`trash/`待删。`classify` 角色优先序 治理>输入>交付>工具（根文件优先、歧义/不确定停下问人、history/trash archive、`--strict` 冲突退出码4）；`init --subproject` 建三件套+父台账“子项目指针”；`check` 诊断三件套不全/仅 AGENTS/未登记指针/bundle 内 AGENTS 不误报；`configVersion=2`（`output` 纳入 roots、显式 bundle 行才豁免、旧 config 缺字段回落旧默认、自定义迁移需 `--migrate-config`）。
- **MCP 插件协同协议 v0.4（ALM 侧实现）**：`memory mcp capabilities/detect/install [--dry-run]/adopt [--dry-run]/rollback [--dry-run]/probe [--deep]/log/list|status|refresh/start|stop|toggle|uninstall`；`mcp-plugin.json` 优先读取/校验、受管安装 `install.ps1 -Managed` + 环境合并防递归、预置 `.preseed.json` 接管、`runtimePaths=["config.json","output"]` 跨升级/回滚保留、按 `opId` 配对仅保留上一版 1 份 `_archive`+`backup` 并由 sweep 保护、`/health` 身份/root/ready/scheduler/logBytes 校验、`serviceEnabled`/`pausedByUser`/全局开关三层语义与 Guardian（15s 探测、3s/10s/30s 退避、最多 3 次）、GUI 回滚/探测/健康/接管/dry-run 入口、日志 1MiB×3 轮转（不打印凭据/配置内容）。`plugin-glm 0.9.0` 侧配合项已实现，**ALM 1.5.13 实机联调/T1–T32 联合验收待完成**；ALM 不调用/不代理 GLM 业务工具。
- **R0/R1 铁律治理补强（1.5.13 用户新增；2026-12-19 正式实现合并单表 + CLI 等价；历史称 P0）**：唯一入口「R0/R1 铁律清单与候选」合并单表——一张表按**类别**列区分全局条目/待确认候选/已隔离候选/待裁决冲突；列：展 / ID（独立列）/ 类别 / 优先级 / 主题·标题 / 来源 / 前→后 / 冲突分析 / 状态 / 操作；展开为多张字段表格（基本信息表、评分与隔离表、条款清单表、冲突汇总表与判定口径、冲突对象表、来源引用表、前→后表、操作与 CLI 表；冲突行为冲突基本信息表、冲突方对比表、A/B 条款清单表、操作与 CLI 表），支持全部展开/全部折叠与逐行展开（`data-mv-*`），顶部 CLI 等价命令条（`memory help` 可查）。全局条目行内可升 R0 全局铁律、**降级**（M 项目记忆 / A 原始归档，默认 A 原始归档·索引；旧铁律降为 A 摘要+证据，不再每轮注入）、**忽略/恢复启用**（停用，不删除）、**删除**（自动生成部分备份+二次确认+审计）；待确认候选可确认晋升/合并/替换 R0 全局铁律、否决、暂缓 7 天、并存、重新隔离（已从隔离恢复）；隔离候选可**恢复候选**（仍需确认/否决/暂缓）、**直接晋升 R0 全局铁律**（显式 `confirm:true` 二次确认+审计，标签 `quarantine-restored`）；冲突行可保留 A/保留 B/合并/暂缓/否决 B；所有写操作二次确认，取消后自动恢复合并单表。CLI 等价：`memory p0-candidates --quarantine-restore/--quarantine-reisolate <id>`、`--quarantine-promote <id 或 all> --confirm`、`memory disable/enable <id...>`、`memory forget <id> --confirm`（删除前部分备份；`p0-candidates` 为兼容旧命令名，操作对象为 R0/R1 铁律候选）。
- **腾讯记忆 2.0.2 对标分析与 GLM 反方评审**（内部）：`docs/1.5.13-腾讯记忆2.0.2对标分析与问题清单.md` v1.4 经 GLM 反方一次性评审多轮修订，R6 `task-mxtfxjdl-pgtckj` 通过 P0/P1/P2=0（P3/P4 非阻断转修复方案）；本轮未实施记忆/Skill 重构，修复方案另出后经评审与用户许可再实施。

### 1.5.13 回归/自检 Rust 提速与 MCP v1.4 准入补齐（2026-12-20）

- **alm-fastcheck（Rust 纯 std，`tools/alm-fastcheck/alm-fastcheck.exe`）**：`inventory/selfcheck/consistency/regress/fix/clean/bench/selftest`；`regress` 每测试独立 data/logs/temp + Job Object 整树、超时串行重试；`fix` 仅改当前版本白名单字段（package/skills/README 标题与当前版本行）并备份/journal/回滚；`clean` 清单化且保护备份；缓存 `~/.agent-memory/tmp/fastcheck-cache-<hash>` 版本头+单写者。实测 D 热缓存合计 ~5.7ms（≤200ms 达标）、行为回归 173/173 一致且正收益；用户口径：不要求 10x、有正收益即可、不允许退化、持续优化。详见 `tools/alm-fastcheck/README.md` 与 `docs/1.5.13-fastcheck-基准与验收报告.md`。
- **alm-mcp-v1 v1.4 准入与控制面补齐（A06–A15 核心）**：`engine/mcp-manifest-v14.mjs` 全字段校验（profile×tier、H1–H12 静态、shell/secret/path/queue、JCS manifestHash、treeHash）+ `engine/mcp-admission.mjs`（allowlist、HMAC 票据、`mcp-admissions.json`、审计 `logs/mcp-audit.jsonl` 哈希链、`logs/mcp-ops.jsonl`、revoke、tools 只读摘要、恢复例外）；`engine/mcp-conformance.mjs` 接入全量校验；`gui-server.mjs` 增 `validate/admit/{id}/admission|tickets|tools/ticket/revoke/audit`；CLI 增 `mcp validate/admit/tools/ticket list|show|revoke/pause/resume/upgrade` 与 `/help`；退出码 7/8/9/6 映射；`tests/mcp-admission.mjs` 契约测试全 PASS。
- **alm-mcp-v1 v1.4 契约、准入与测试通道（A16–A19 文档同步）**：标准名 `alm-mcp-v1`（规范 1.0 / manifest `schema:1` / `standardVersion:1.4` / 产品 1.5.13；1.x 兼容，缺 v1.4 字段按 legacy 缺省）。清单字段含 `pauseMode`（`stop-only`/`native`）、`pauseLevel`（`A`/`B`）、`queue.persistence`、`lifecycle.pause`/`lifecycle.resume`、`health.state`/`health.paused`。`GET /api/mcp-plugins/capabilities` 返回 `standard`/`standardVersion`/`productVersion`/`features.pauseResume`/`apiTestChannel`；GUI 缺特性时禁用不支持按钮并展示 `legacy_degraded`（“只保证不再派发新任务，在途任务可能丢失”）与 `integrationSuspended` 红色横幅、详情只读 tabs（概览/健康/工具/准入记录/日志）。API 测试通道 `api-test-channel` 采用一次性 HMAC `testToken`（绑定用途/pluginId/path 作用域）：`POST /api/mcp-admission/test`、`GET /api/mcp-admission/test/{testId}`（仅回环、fail-closed、六套件 manifest/static/admission/protocol/lifecycle/sandbox）；CLI `memory mcp test-token` 与 `memory mcp test` 走同一闸门。official 准入需用户/当轮授权的 allowlist（id+version+manifestHash，可选 treeHash/sourceDigest 全等）；local/dev 可 confirm+审计；`legacy_degraded` 票据放行既有启停/刷新/切换/回滚/复检，仅禁止扩权。新增 CLI：`memory mcp validate <dir|id> --profile official|local|dev`、`memory mcp admit <dir|id> --profile ... --yes [--dry-run]`、`memory mcp tools <id>`、`memory mcp ticket list|show|revoke`、`memory mcp pause|resume <id> --yes`、`memory mcp upgrade <dir|id> --yes`、`memory mcp test-token`、`memory mcp test`、`memory mcp reconcile`、`memory mcp revalidate --yes`、`memory mcp ops`。规范与 schema 见包内 `docs/alm-mcp-v1-v1.4.md`、`docs/alm-mcp-v1-v1.4-版本取代说明.md`、`docs/alm-mcp-v1-manifest-schema-v1.4.json`、`docs/alm-mcp-v1-v1.4-spec-compliance.md`。
- **Rust 网关、Node 根因治理与事件循环预算（A23–A28b）**：`memory gui` 默认启动 Rust 网关 `tools/alm-gateway/alm-gateway.exe`（参数化 host/port、热快照、SSE 流式代理、`server=rust`/`executor=rust`、动态端口切换）+ 常驻 Node `--backend-only` 后端；插件生命周期由 `alm-lifecycle.exe`（Windows Job Object/命名互斥量/无黑框）执行。Node 后端提供 `/api/gateway/snapshot`（仅本机回环直连；经网关访问一律 404），由 `engine/plugin-snapshot-worker.mjs` 在 `worker_threads` 每 80ms 主动刷新；网关闭环内单线程每 80ms 组合轮询，代理写成功后 1 秒加速为 20ms，`x-state-age-ms`/`stateAgeMs` 从 `computedAt` 起算。配置项：`nodeMemorySoftMB=512`、`nodeMemoryHardMB=1024`（128–8192，soft<hard）、`nodeMemCacheMax=4`（1–8，LRU 淘汰前 flush）、`nodeMemoryRestartMode` 默认 `warn-only`（只写 `node.memory.hard` 告警、不自动重启；沙箱硬重启用例通过且真机稳态 RSS<512MB 后才按流程切 `restart`）。看门狗：30s 启动宽限期、软线审计、硬线排水 10s（在途写+插件操作；新写 503 `backend-restarting`，超时对未完成写回 503 并逐个审计 `node.op.aborted`，处理函数 settled 后才换代）、同端口安全换代（等新后端 `/health` 就绪最多 20s；旧进程写 `node.restart.recovered` 并更新 `gui.pid`；失败先复查、结束自拉新进程并重绑原端口，写 `node.restart.canceled` + `pid-restored`，不产生假 recovered）、10 分钟 3 次后风暴保护 `restart-blocked` 只读降级 + GUI 横幅。`/health` 与 `/api/runtime` 暴露 `nodeGuard{rssMB,heapUsedMB,externalMB,arrayBuffersMB,softMB,hardMB,memoryState,restarts,restartMode,eventLoopLagMs}`；事件循环 lag 主验收为可写一次性沙箱直连 Node 并发 8 快照+写负载 60s（预热 10s，5s 窗口 P95 最大 16.38ms ≤50ms，`tests/node-lag-acceptance.mjs`）；真实数据副本内存闸门稳态 RSS 381.4MB（<512MB），1/2/3 实例 RSS 331.3/497.4/472.2MB。详见 `docs/1.5.13-R2-Node根因治理实施计划-ALM.md`。
- **提请拍板 P0 与 P0 技能（2026-12-21）**：全局 P0 新增「提请拍板」硬规则（`提请拍板：选择、批准、定范围或接受风险前，须加载 decision-briefing-seven-elements 输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）；禁只列待定项；验收通过后的非阻塞须知只给默认建议与告知，不再阻塞拍板。`；基线 1187/1200 tokens，余量 13）；`AGENTS.md` 开工许可闸门与 `project-governance`/`project-file-governance`/`agent-local-memory-journal` 技能同步该条；`decision-briefing-seven-elements` 作为 P0 builtin skill（含 `references/REFERENCE.md`）进入 P0 技能索引，`memory skill register-builtins` + 宿主同步后生效。
- **新装首启自动闸门（2026-12-21，GLM 复核修订）**：仅全新安装（installer 在无旧运行时且无既有记忆数据时写入 `node-auto-gate-pending.json`；无该标记的升级/既有安装跳过，不自动改配置）且未显式配置 `nodeMemoryRestartMode` 时启用：先以 `warn-only` 启动并等待 30s 稳定（`--node-auto-gate-start-ms`，测试覆盖），再进入 30s 观察窗（`--node-auto-gate-ms`）：RSS 峰值/末值 < `nodeMemorySoftMB`、≥1 个事件循环窗口且 P95≤50ms、无硬线告警、预算合法 → 先持久化 `nodeMemoryRestartMode=restart` 再原子写 `node-auto-gate.json`（passed）并审计 `node.restart.gate-start`→`node.restart.gate-passed`；失败保持 `warn-only`，标记 failed+attempts，最多 3 次有限重试（第 3 次失败后 `failed-terminal`）；`passed` 标记但配置缺失时重跑，不沿用陈旧标记；显式配置优先（即使有 pending 标记也不启用）；`--node-auto-gate-force/--node-auto-gate-fail/--node-auto-gate-start-ms/--node-auto-gate-ms` 仅在 `AGENT_MEMORY_TEST=1` 测试隔离环境生效；`/api/runtime` 的 `nodeGuard.autoGate` 暴露状态/原因/attempts/RSS 峰值/事件循环 P95。安装器新装 pending 写入由 `tests/install-duplicate.mjs`（真实临时 HomeRoot 安装）断言，且 `tests/node-policy.mjs` 静态断言 pending 写入先于安装后检查（`p0-baseline apply`）。插件-glm 隔离实例补测：临时数据目录/随机端口/临时 profile + `autoStart=false`，不触碰真实 9030，真实 0.11.0 暂停/恢复传播实测通过（补充 A31 只读快照跳过项）。

### 精准记忆管理与召回

- **项目隔离 + 全局共享**：每个项目一份记忆，跨项目约定和偏好进全局；同一项目下的多个 agent 共用这份数据。
- **v7 记忆分层（官方口径；旧 P0–P6 仅兼容别名）**：
  - R0 全局铁律每轮进入 system（全局只留 R0 全局铁律，跨项目共享）；
  - R1 项目铁律（旧 P1 已确认项目，分类口径不改变注入行为）与 M 项目记忆每轮有资格按需相关性召回（无轮次闸，相关性 + 优先级排序加权，预算/条数截断；默认只落项目域）；
  - G 治理与蒸馏承载蒸馏产物/候选/巡检/冲突；T 场景策略、H 用户画像本轮仅统一术语、查询与条件层识别（真实库均为 0 条）；
  - A 原始归档（摘要+证据 / 索引归档）仅手动检索，不自动注入。
- **事实层不衰减**：`kind=fact` 不参与时间衰减、不被片段淘汰。
- **混合召回**：中英文关键词 + 可选本地 ONNX 向量模型 `bge-small-zh-v1.5`；模型缺失时自动退回纯关键词。
- **结构化事实**：解析 `subject / attribute / value / validFrom`，支持版本过滤与一跳实体扩展。
- **精准过滤**：语义相对窗口、实词锚定、寒暄/闲聊意图过滤，减少“语义相近但问的不是同一件事”的误注入。
- **稳定注入**：R0 全局铁律进 system；R1/M 等可召回层动态追加到最新 user 消息末尾，不回改历史，保住前缀缓存。
- **写入与可靠性**：跨进程锁、WAL、快照、日/周/月备份、`memory doctor` 体检与修复。
- **自动写入（1.5.12 默认开启）**：`autoCapture` 默认 `prompt`——OpenCode 插件与 WorkBuddy/Codex hook 把 ≥20 字提问写入项目域 `priority=4`（M 项目记忆层）、`ephemeral=true`（TTL 参数 `autoCaptureTtlDays` 默认 **7 天**、可配 **1–30 天**、`auto-capture` 标签、脱敏后），每项目每日上限 `autoCaptureDailyMax=30`；可 `memory config --apply '{"autoCapture":"off"}'` 关闭、`'{"autoCaptureTtlDays":30}'` 延长；不会自动写全局、fact、R0/R1 铁律与 G 治理层（旧 P0–P3）。WorkBuddy/Codex hook 只捕获 prompt（事件缺 cwd 记 `hook.cwd-missing` 并跳过，不回退宿主目录）；OpenCode 插件另捕获工具摘要。提问原文会进本地库与每日备份（默认 ≤7 天、可配到 ≤30 天；备份按 14/8/6 份轮换；敏感项目建议保持默认或关闭）。
- **项目身份统一与绑定**：`engine/project-identity.mjs` 供 CLI / OpenCode 插件 / hook / GUI 共用；根标记含 `.alm-project.json`（只写项目名，不写 id）。新项目写入自动登记；已有项目可 `memory projects bind --path <项目根>` 绑定（子目录统一归同一项目），`unbind` 解除，`export`/`import` 快照回滚，`lookup` 查看旧桶；宽泛目录（盘符根/home/Temp 等）不可绑定。读取不写登记；未绑定子目录不继承上级项目记忆，只提示。

### Skill 管理

- Skill 库：全局/项目级；P0–P9 优先级；按需召回，GUI 卡片展示。
- 生命周期：`memory skill list | install | set-priority | disable | enable | index`。
- 跨宿主同步：启用中的 skill 自动同步到已接入宿主；停用后归档，宿主不再加载。
- 插件 skill 自动纳入：安装 MCP 插件时加入全局 skill 库并同步宿主。
- 经验蒸馏：从记忆里提取规则生成 skill 草稿；P1 → P0 必须人工确认。

### MCP 插件管理

- 安装本地插件目录或 ZIP：`memory mcp install <目录或ZIP> --agents opencode --yes`；`--dry-run` 零写入输出计划（blockers/would/previous）。
- 协议 v0.4 管理命令：`memory mcp capabilities --json`、`memory mcp adopt <预留目录> --yes [--dry-run]`、`memory mcp rollback plugin-glm --yes [--dry-run|--restore-config]`、`memory mcp probe plugin-glm [--deep] [--json]`、`memory mcp log [--lines N] [--json]`、`memory mcp list|status --refresh`。
- 健康/托管：`/health` 返回 `plugin/version/pid/port/root/ready/scheduler/logBytes`（不依赖登录）；服务状态 `healthy/degraded/unhealthy/stopped/tampered`；`serviceEnabled`（托管开关）+`pausedByUser`+全局 `enabled` 三层语义，ON 时 Guardian 守护并保护运行实例在宿主 teardown 时保持后台；全局关或切 OFF 停止 ALM 托管实例但不杀手动外部进程（标 `external-unmanaged`）。
- 从 GitHub 获取最新版：`memory mcp latest --repo Chenxg-2024/plugin-glm`；GUI 里点“获取 GitHub 最新版”。对 plugin-glm 要求官方 zip asset：无 asset 返回 `github-asset-missing` 并提示改用本地 zip；zipball 仅显式 `--allow-zipball` 二次确认可用并标非官方 digest。
- 下载不等于可运行：安装会解压、校验、写宿主配置/profile/skill；是否运行插件安装器取决于所选宿主与确认项。

### MCP 工具与治理（外部插件说明，非本包内置工具）

- 说明：`plugin-glm` 是独立的外部 MCP 插件，不随本包安装，ALM 不调用/不代理其业务工具；以下仅为兼容/安装说明（1.6.0 起由插件市场管理）。外部插件提供 MCP 工具：`glm_wait(timeoutSec)` 用于等待任务结果，`timeoutSec` 控制单次等待上限；`glm_status` 查询登录、页面与任务状态。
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
# 解压安装包后进入目录：双击 install.cmd 打开主菜单（安装/升级、修复/补装、状态检查、卸载、退出）
# 或命令行直接安装（默认目标 OpenCode）
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -Target opencode -Yes

# 其它宿主
.\install.ps1 -Target pi -Yes
.\install.ps1 -Target workbuddy -Yes
.\install.ps1 -Target codex -Yes
```

`install.cmd` 菜单：1 安装/升级、2 修复/补装（`-UpgradeOnly`）、3 状态检查（只读）、4 卸载、5 退出；`install.cmd /help` 查看用法，`install.cmd /status` 只读检查。宿主编号：1 OpenCode（默认）、2 Codex、3 WorkBuddy、4 Pi、5 Loomy、6 Hermes、7 全部检测到的宿主。

Linux / macOS：

```bash
sh ./install.sh --yes
```

安装器会备份旧运行时、执行交付检查，并保留 `~/.agent-memory` 中已有记忆。

### 跑起来并看到数据

```text
memory --version
memory stats
memory add "修复前先跑测试" --kind fact --scope project --priority 4 --q1 --q2 --q3   # M 项目记忆（旧 priority 4）
memory list --layer M
memory search "修复前先跑测试" --layer M
memory gui                # Web 界面，默认 127.0.0.1:8784
memory cache-standard --agent all
```

`--q1 --q2 --q3` 是写入前三问；R0/R1 铁律（旧 P0/P1）不能通过 `memory add` 直接写入，需走 R0 全局铁律候选确认流程（`memory p0-candidates --confirm <id|all>`，命令名保留兼容）；提升为 R0/R1 用 `memory priority <id> 0|1 --confirm`。最后一条命令会列出各宿主/上下文的缓存命中率；`memory stats --json` 可看到记忆计数、v7 分层计数与向量状态。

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

## 完整命令索引（与 CLI / BLUEPRINT / SKILL 对齐）

- 记忆与候选：`memory remember`、`memory p1-candidates`（兼容旧命令名，列出项目铁律候选）、`memory capture`、`memory add`、`memory search`、`memory list --layer … [--condition …]`、`memory import`。
- 跨 agent 对话结论（1.5.13）：`memory conversations sync [--if-stale] [--force]`、`memory conversations status`、`memory handoff "结论"`；MCP 工具 `memory_handoff`；代码/安装包默认 `autoConclusion=off`，显式 opt-in 才读取宿主会话库。
- 项目与蒸馏：`memory projects stats|repair|assign|bind|unbind|export|import|lookup`、`memory distill`、`memory distill auto --apply [--p5-only]`。
- 质量与治理：`memory verify`、`memory cleanup [--dry-run]`、`memory capture cleanup [--dry-run]`、`memory grill`、`memory p0-bootstrap`、`memory rollback --list | --to <runtime-*>`。
- 台账与治理：`memory ledger scan|snapshot|query|json|check-json|add|move|delete|archive`；`memory governance ... --adopt --no-coverage`；治理可复用开关见 `governance.json`。
- MCP：`memory mcp list|status|detect|capabilities|latest|install [--dry-run]|adopt [--dry-run]|rollback [--dry-run|--restore-config]|probe [--deep]|log|refresh|enable|disable|autostart|toggle|start|stop|uninstall`；`memory mcp install --github Chenxg-2024/plugin-glm --agents opencode --yes`。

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

## 1.6.0 修复轮（2026-12-26；不升版本，8 项 UX 修复并入 1.6.0）

说明：用户 2026-12-26 明确“不升 1.6.1；1.6.0 未过关，修复项并入 1.6.0 重打包”。本轮保持 version=1.6.0 / releaseLabel=1.6.0，新增 `buildTag="ux-fix-20261226"` 辨识；旧第六版包归档 `history/archive/pre-1.6.0-ux-fix-20261226/`（保留 1 份回滚）；`install.ps1 -PackageZip <zip>` 安装时从 zip 计算 `packageSha256` 写入三处 `runtime.json`；`tools/install-postcheck.mjs` 比对 `buildTag` 与 `packageSha256`（与 DELIVERY 自动数字块记录值一致）。

8 项修复（顺序 F2→F1→F3→F4→F6→F5→F7→F8，每项自检 + GLM 初检 P0=0/P1=0 后进入下一个）：
- F2 工具调用捕获 + goal 续跑误捕获：工具调用完整正文/结果保留与专用窗口/计数排除（`local-memory.ts` addEntry/onToolAfter、memory-engine visibleRecords/search-list/includeToolLog）；`isHostInjectedText` 扩展过滤 `Continue working toward the active goal`/中段 `<untrusted_objective>`；真实库工具记录迁移 929 条（`output/migrate-tool-logs-20261226.json`）、注入捕获清理（`output/cleanup-injected-20261226.json`）；GLM 初检 `task-my3zewea-j5vakp` 通过。
- F1 MCP 自带 Skill 本地调用 + 卡片/多选/批量：P0 常驻 / P1 本地可调用徽章；MCP `memory_skill_recall` / `memory_skill_read`（工具 12 个）；Skill 页卡片网格/勾选/全选/反选/批量；GLM 初检 `task-my40xjrq-nv71cz` 通过。
- F3 Skill 本地调用/批量修复：`skill-recall.mjs` skillLocalCallable/skillCardSummary/renderSkillCard；`/api/skill-registry/batch`；GLM 初检 `task-my41spzf-ql3pqn` 通过。
- F4 项目管理跳转与详情：`/api/projects` 聚合缓存+summary/agents/lastAt/byLayer/disabledCount；`/api/projects/detail`；双击/查看记忆=视图过滤不改绑定；详情卡可编辑别名/路径；GLM 初检 `task-my42if4s-8wjfpo` 通过。
- F6 宿主 Skill 管理 + 三级目录归档/唤出：`engine/host-skills.mjs` 6 宿主只读扫描（30s 缓存、热≤300ms）、hostState excluded/archived、同步不复活、仅托管可归档、archive→`_archive/hosts/<host>/<category>/<name>.tar.gz`+index、restore/import、full-consistency 豁免；GLM 初检 r1 `task-my43e20g-d97mib` 未通过（P1=1 根级 restore 目录）→ 修复 → 复审 r2 通过（P0=0/P1=0）。
- F5 Skill 市场 + MCP 插件市场 + 可配置 URL：`engine/market-sources.mjs` / `market-source-resolver.mjs` / `skill-market.mjs` / `plugin-market.mjs`；默认仅 builtin 不联网、URL 源默认关、仅 https 443/本地目录（拒 http/内网/回环+解析后 IP 复检）、超时 10s/响应≤2MB/zip≤20MB/文件≤500/缓存 600s；两步识别（索引类 GitHub raw index/raw JSON/Release/zip/本地目录 → repo tree）；静态扫描/ sha256/ zip 符号链接三层防护/同名 `.backups` 完整备份/内置同名拒绝/卸载归档；插件 repo 白名单+第三方 trustThirdParty；前端 Skill 市场 Tab + 插件管理页插件市场 Tab；GLM r1 `task-my455k2l-4gtuo6` 未通过（P1=1 zip 符号链接）→ 修复 → r2 `task-my45hkt3-asrwhy` 通过（P0=0/P1=0）。
- F7 系统管理性能：`engine/sweep-size-worker.mjs` + `sweepStatusFast`（60s 缓存 + depth1 近似 + worker_threads 后台精确 + 失败回退近似 5s 短 TTL）；`/api/sweep/status` 默认快速（`?refresh=1` 强制重算 / `?full=1` 同步兼容）；前端 15s 数据缓存/非阻塞/自动 bypass 重试/统计时间与精确/近似标记；真实库只读 cold 92.6ms / warm 44.65ms / worker 2103ms（原同步 1830ms）；GLM 初检 `task-my461vpu-f4h9ci` 通过（P2-1/P2-2 已顺手修）。
- F8 历史数据清理（用户授权“一个不留”）：T801 `tools/cleanup-history.mjs` + `tests/backup-cleanup-dryrun.mjs` 34 PASS/0 FAIL；dry-run 清单 `output/cleanup-history-dryrun-20261226.json`（110 项/33493 文件/9,529,861,913B；sha256 `81b2948615efa479a719a2b0a199ecb7435671a40e799306eef000b3d7940b5e`；garbage 21；exempt 1；excluded 27；whitelist 18）；T802 删除前 GLM 复核 r1 `task-my46khfr-krlekm` 通过 → 加固 → r2 `task-my46tgtt-gskqep` 通过；T803 执行：先建当前干净库备份 `~/.agent-memory/backups/clean/2026-12-26.tgz`（256,507,682B/1528 entries/manifest 1.6.0/含 tombstones+records+wal/sha256 `43e07a841fbb388cc288e1f1b0d9942e7d55d1bab018554c586e5e3bf2d27db8`）再按已复核清单逐路径删除（deleted 110/errors 0/remaining 0/healthy true；回执 `output/cleanup-history-20261226.json`）；独立复检 remaining 0、白名单 14 项存在、JSON 5 项可解析、CLI stats exit 0；T804 初检 `task-my48e7pt-5d3lbm` 通过（P0=0/P1=0）。保留待授权：`~/.config/opencode/plugins-backup`（307MB/900 文件，不在 D8 清单）、tmp ≤24h 4 项、exempt `backup/plugin-glm-my4482q2-9cfdb2`、`pre-1.6.0-ux-fix-migration` 安全备份与 `pre-1.6.0-ux-fix-20261226` 回滚目录白名单。
- 回归与治理：全量回归 `node tests/run-all.mjs` **192/192 全部通过**（444.3s，日志 `output/v7-160-run-all-20261226-uxfix3.log`；LOCAL=192）；BLUEPRINT 矩阵 tests=192 rows=219；资产台账 A 行 1072（去重 A-1059..A-1064 重复行后）+ 变更记录；progress T179-53；change-gate --source OK、governance ok、水印 add/check。
- F9 交付与收尾（保持 1.6.0 不升版本）：`buildTag="ux-fix-20261226"` + `install.ps1 -PackageZip` 计算 `packageSha256` 写入三处 `runtime.json`，`install-postcheck` 比对 buildTag/packageSha256；旧第六版包归档 `history/archive/pre-1.6.0-ux-fix-20261226/`（保留 1 份回滚）；P2-3 已复现定位并修复（sweep-gui 用未来 now 写 state 使 GUI 启动自动 spawn 无 projects 的 deep 与 POST deep 抢锁；锁冲突 `locked:true` 早退被 spawnSweep 误记 no-state → CLI 专用退出码 75 不记失败；sweep deep 历史白名单先 latestMtimeMs 截断判定再 treeSize，避免系统 temp 遗留大目录拖慢）；全量回归首轮暴露的 F1 回归已修（重复工具动作提示读不到 tool-log 专用窗口 → `loadToolLogRecords` 仅用于 habit 统计，不进召回/注入/计数）；测试断言同步（http-smoke 12 工具、harness F1 预算/计数口径、old-files F8 清理后保留策略、plan-selfcheck BLUEPRINT 标题、mcp-lifecycle-executor pid 文件竞态、sweep-performance 独占串行）；最终包/安装/一致性/门禁/双批双审双签见 `1.6.0-DELIVERY.md` 与 `docs/reviews/1.6.0-ux-fixes/`。
- F10 P0 修复（MCP 停止/更新/野进程清理，并入 1.6.0 修复轮）：`engine/mcp-plugins.mjs` 新增 `forceKillPluginProcesses`（lock/health/root/脚本名匹配 → taskkill /T /F + Rust terminate + 轮询确认），`stopPlugin`/`uninstallPlugin`/`installPlugin`/`adoptPlugin`/`rollbackPlugin` 强制停止并清理野进程后再卸载/注册；`gui-server` stop 路由改调 `stopPlugin(force:true)`、adopt 透传 allowUnmarked、upload 透传 serviceEnabled；`gui/app.js` MCP 卡片新增 停止/更新/重新接管 按钮（更新支持本地目录或 ZIP，按受管安装目录处理；手动运行安装脚本后可重新接管），app.js hash `13CDE82051743FA3EB067CCFC74E2F4597B7EFC444AA3AFFBDCC5366E2D36BAF`；`tests/mcp-plugins.mjs` 新增 F10 沙盘断言；全量回归 192/192（`output/v7-160-run-all-20261226-uxfix9.log`）。
- 边界：未推 GitHub、未公开发布、未切换 v7 默认路径；最终交付包与双批双审双签检验报告见 `output/` 与 `docs/reviews/`（T903/T904）。

<!-- wm:7a67f656a6 WMA:Ansel Chen byline=0 orig=5b22e4bd9ce88085efbc9a416e73656c204368656e225d -->
​‌​‌​​​​​​​​​​‌​‌​​‌​‌‌‌‌‌‌‌​​​‌‌‌​‌‌​​​​​‌‌‌‌​​‌‌‌‌‌​‌‌‌‌‌​​‌‌‌‌​‌​‌‌​‌‌​‌‌‌​‌​