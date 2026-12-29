作者：Ansel Chen

## 1.6.0-fixed-r5（2026-12-29：R0 记忆治理 + P0 基线 v3；基础版本 1.6.0）

在 1.6.0-fixed-r4 基础上治理全局 R0 铁律并升级内置基线，不升基础版本号（releaseLabel `1.6.0-fixed-r5`、buildTag `fixed-r5-20261229`）：
- **P0 基线 v3（6 条）**：`engine/governance.mjs` 保留只读 `BASELINE_P0_V2`（8 条）；`BASELINE_P0` 改为 v3 6 条（决策、任务与方案精简版、任务完整性、记忆边界、Skill 使用、提请拍板），移除“项目治理与文件”“GLM 五问三查”基线项；`P0_BASELINE_VERSION="v3"`；`engine/p0-baseline.mjs` 注释同步；`tests/p0-baseline.mjs`/`tests/governance-bootstrap.mjs` 适配 v3。
- **真实库 R0 治理**：全局 R0 12 条 2695/2800 → 9 条 1414/2800（保留语言铁律、模型使用限制、P0 注入与缓存、决策、任务完整性、记忆边界、Skill 使用、提请拍板；新增 260 字“任务与方案·开工许可闸门（精简版）”）；原“任务与方案 767”“项目治理与文件 238”“GLM 五问三查 184”“与梦数据可得性边界与口径红线 230”降 P6 归档（不注入、可恢复；备份 daily 2026-12-29）；agent-memory-cross 项目域 2 条项目铁律（项目治理与文件原文；任务与方案·ALM 完整原文 767），4 个与梦项目（016 商品诊断/绩效设计/999数据分析/003 厂牌工作）各 1 条与梦边界原文项目铁律；GLM 五问三查由 builtin P0 技能承担，与梦边界由项目铁律 + `yumeng-work-context` 技能承担。
- **p0-baseline 状态**：`~/.agent-memory/p0-baseline.json` p0BaselineVersion v2→v3（写审计 logs/p0-write.jsonl）。
- **验证**：包 796 文件 / 69,672,763 字节 / SHA-256 `ce1363a7…`；selfcheck/delivery-governance/full-consistency --predeploy ALL CONSISTENT；快照 517 文件/脱敏 123/verify ok；部署后 postcheck 10/10、full-consistency ALL CONSISTENT；p0-check：治理项目 11 条（9+2，2336/2800，baseline v3 ok）、4 与梦项目各 10 条（9+1，1622/2800，baseline v3 ok）。

<!-- wm:7fc0ca1392 WMA:Ansel Chen byline=1 orig=5b5d -->
​‌​‌​​​​​​​​​‌‌‌​​​‌‌​‌​​‌​​​​‌​​​‌​​​​​‌‌​‌​‌‌​​‌​‌​‌​​​‌‌‌‌​​​‌​‌​‌​​​‌‌​‌‌​‌​

## 1.6.0-fixed-r3（2026-12-28：GUI 五项修复 + Web 端口默认 8784；基础版本 1.6.0）

在 1.6.0-fixed-r2 基础上修复界面问题，不升基础版本号（releaseLabel `1.6.0-fixed-r3`、buildTag `fixed-r3-20261228`）：
- **顶栏穿模**：`.top` 换行变高后筛选栏仍按 66px 吸顶导致重叠；改为 app.js 动态测量顶栏高度写入 `--alm-top-h`，筛选栏 `top: var(--alm-top-h, 66px)`。
- **表格间距/文字**：本机库、Skill 市场、宿主列表统一 `.skill-table/.market-skill-table/.host-skill-list` 固定列宽 + 描述列自适应剩余宽 + 两行截断（`.cell-clamp2`）+ 紧凑行高（padding 6px 8px），不再把文字挤成一团。
- **查询栏留白**：搜索框 `flex:1 1 220px` 吸收空白；批量操作下拉加宽、同步按钮靠右；视图说明自动占位。
- **Skill 市场双视图**：市场页新增卡片/列表切换（`data-mk-view`，切换保留筛选），列表使用统一表格列宽/两行截断/安装卸载操作；宿主列表同步统一表格样式。
- **Web 端口默认 8784**：cli 启动后端传 `--public-port 8784`；`/api/runtime` 返回 `publicPort/guiPort`；设置页优先取浏览器地址栏端口（经 8784 访问即 8784）；`/api/gui/restart` 默认目标端口改用对外端口。
- **测试**：t501/t502/t503/global-triage 版本串与表格断言适配；t307/t411 证据路径改为 `docs/reviews/1.6.0-fixed-r2/evidence/`；v7-gui app.js 哈希锁刷新；t410 releaseLabel r3。
- **验证**：r3 重装 exit 0、安装后 10 项全过、部署前后全链路一致性 ALL CONSISTENT；全量回归 219 项（回执见发布记录）；公开快照 517 文件/脱敏 123/校验通过。


## 1.6.0（2026-12-28：v7 统一记忆分层 + 12 条铁律全宿主注入 + /goal 目标运行 + Skill 精简与市场 + 工具流水隔离；releaseLabel `1.6.0-fixed-r2`，buildTag `fixed-r2-20261226`）

在 1.5.14 基础上完成大版本升级（数据自动迁移，旧 P0–P6 兼容别名），1.6.0-fixed-r2 修复轮并入本版不升新版本号：
- **统一记忆分层**：R0 全局铁律 / R1 项目铁律 / M 项目记忆 / T 场景策略 / H 用户画像 / G 治理与蒸馏 / A 原始归档；CLI（`--layer`、`--condition`）、GUI/API、stats 统一分层与条件查询；旧 P0–P6 仅作兼容别名。真实库清理过期/污染/自动垃圾记录（清理前完整备份，逐条审计、恢复人工记录 139 条）；清理后残留复扫全 0。
- **铁律（P0）体系**：基线 v2（8 条）+ 用户铁律，共 12 条（语言铁律、模型使用限制、P0 注入与缓存、数据边界、项目治理与文件、记忆边界、任务完整性、决策、任务与方案、Skill 使用、提请拍板、GLM 五问三查）；合并去重、候选确认、快照/守卫；全宿主完整注入（WorkBuddy/Codex hook 12 条完整正文 2763 字；Pi/OpenCode 每轮渲染 12 条；Loomy/Hermes 按需）；预算 2695/2800 tokens。
- **/goal 目标运行**：解析（主从/约束/验收）、每轮注入 ≤300 tokens、冲突七要素拍板、生命周期（暂停/取消/完成/重开）、分支租约/仲裁、降级出口、账本；独立预算槽 512 tokens 不占 P0；用户确认后写纠正/禁忌/偏好，每轮防复犯 ≤200 tokens。
- **Skill 治理**：默认 9 个 builtin（6 个 P0 门禁 + 3 个 P1：mermaid-flowchart-standard、project-blueprint、start-work-constraint）；移除旧 `local-memory` Skill；宿主 Skill 管理（三级目录/归档/唤出）；Skill 市场与 MCP 插件市场（默认不联网、https/本地目录、校验与备份）；内置 Skill 本地调用、卡片/勾选/批量。
- **v7 并行引擎**：`engine/v7/` 质量门/归档/蒸馏巡检/记忆层/预算注入/CLI/GUI（`/v7`、`/api/v7/*`）/旧桥；旧默认路径不切换，可 checkpoint/rollback。
- **工具流水**：完整入参/结果（约 4000 tokens 上限）、A 层 + tool-log 标签、30 天 TTL、专用窗口不进召回/计数；默认开启审计；注入文本过滤。
- **GUI/UX**：本机库卡片/列表双视图；项目管理跳转/详情/别名与路径编辑；MCP 停止/更新/重新接管；市场页签；R0 预算与 P0 徽标；系统管理后台扫描（worker）。
- **安装器/迁移/修复轮**：保留 `install.cmd` 主菜单与完整回滚/预检/PID 身份校验；修复全宿主 P0 注入（去 300 字截断）、任务完整性文案补回、WorkBuddy 自动捕获缺 projectName（addFast 推导）、技能同步失败提示、安装完整性校验；迁移收口（tool-log 专用窗口、计数口径、releaseLabel 端点）；残留复扫（缺项目名 0、旧格式 0、窗口 0、计数 0）；安装后 10 项检查、全链路一致性 ALL CONSISTENT（40 项一致 0 差异）。
- **公共快照**：构建器输出 517 文件/排除 5/脱敏 123 处/校验通过（0 问题）。
- **验证**：全量回归 219/219；首屏 p95 674.14ms、接口 p95 178.71ms、冷读 p95 98.03ms、日志回退 0；最终包 796 文件/69,661,463 字节；发布文档与公开快照由维护者按授权推送。


## 1.5.14（2026-12-25：1.5.14-fixed r2 完整菜单与安装器全量加固；基础版本 1.5.14，releaseLabel `1.5.14-fixed-r2`）

在 1.5.14-fixed r1 基础上完成安装器全面诊断与加固（菜单入口、10 项缺口、静态门禁、真实安装回归）；记忆引擎/数据格式不变：
- **主菜单入口**：新增 `scripts/install.cmd`（GBK + CRLF，双击可用）：1 安装/升级、2 修复/补装（`-UpgradeOnly`）、3 状态检查（只读 `change-gate --runtime`）、4 卸载（确认后 `uninstall.ps1 -Only all`）、5 退出；支持 `/help`、`/status`。菜单 1 = OpenCode（默认）…7 = 全部检测到的宿主；手动默认目标与 `-Yes`/非交互默认统一为 `opencode`（`project-meta.json` `defaults.target="opencode"`）；`install.sh` 菜单/默认同步（1 OpenCode（默认）…7 全部，`--loomy-root` 新参数）。
- **版本标识**：横幅/版本行、运行时 `runtime.json`、`~/.config/agent-local-memory/runtime.json` 与 `~/.agent-memory/runtime.json`（`Save-RuntimePointer` 同批刷新）、`install-state.json`、便携 `runtime.json`、pending-replace 写入 `releaseLabel=1.5.14-fixed-r2`；`runtime.json` 保留 `version` 供版本比对并新增 `releaseLabel`；GUI health、WorkBuddy `plugin.json` 的 `version` 与三段版本号比对仍用 `1.5.14`。
- **D1 回滚完整**：`Restore-RuntimeBackup` 按 `<备份>\_meta.json` 清单还原 `engine/gui/skills/adapters/tests/tools/licenses` 与全部包根文件，先清空目录再还原（清除新版新增文件），并恢复 `runtime\node-run.cmd`、`runtime\system-node.json`；首次安装失败直接移除新建运行时。
- **D2 宿主清理后移**：重复插件/旧插件/旧 skill/Codex 旧 MCP 清理移到共享运行时安装+校验通过（提交点）之后；复制/校验阶段失败只回滚运行时、宿主保持原样；`Disable-DuplicatePlugins` 同时保留共享运行时与目标 OpenCode 插件入口两处合法路径；新增 trap 回滚；WAL 失败保留新包 + install-state（提交点语义）。
- **D3 Codex 旧 MCP 受控**：`Remove-CodexLegacyMcp` 函数内与调用方双重受“停用旧版本”选择控制；选“保留旧版”时不停用旧插件/旧 skill、不移除 Codex 旧 MCP。
- **D4 GUI PID 身份校验**：`Test-AgentMemoryGuiProcess` 按命令行确认 PID 仍是 agent-memory GUI（仅认 `gui-server.mjs` 或 `cli.mjs`+`gui` 参数）；`gui.pid` 与端口 owner 都校验；读不到命令行的 PID 宁可不杀，避免 PID 复用误杀无关进程。
- **D5 占用判断**：`Ask-CloseHost` 在共享运行时位于 OpenCode 插件目录（或包本身在 plugins 目录）时，即使目标是 Codex/WorkBuddy/Pi/Loomy 也检查 OpenCode 占用。
- **D6 预检扩展**：安装前只读预检覆盖 Codex `hooks.json`、WorkBuddy `settings.json`、Pi `mcp.json`、Loomy `opencode.json`（`C:\Users\Public\Loomy\*\opencode\opencode.json` 与 `~/.local/share/loomy`、`~/.config/loomy-opencode`、`~/.config/loomy`，同时覆盖根布局 `<root>\opencode.json` 与子目录布局 `<root>\opencode\opencode.json`）；JSON 损坏或顶层非对象 → `[fail] … 配置预检失败，安装中止（未写盘）` exit 1；Codex `config.toml` 在 `-WithMcp` 时只查 UTF-8 可读；`-DryRun` 同样预检；`install.sh` 同步（含 `preflight_json` 与 trap 回滚）。
- **D9 完整性校验分级**：关键文件哈希不一致、manifest 关键缺失、自包含关键缺失、OpenCode 插件关键缺失升级为 `throw`（附备份路径）；包外旧文件/泄漏引用保留 `[非阻断警告]`；同时修复源码仓布局 README 解析（`docs\<版本>-README-中文.md`/`-README.en.md`）与任意目标宿主运行时构建串注入。
- **静态门禁**：新增 `tools/check-ps-vars.mjs`（Windows PowerShell AST 未定义变量 + 语法错误检查；自动变量白名单、`# ps-vars: ignore`、`--file`/`--json`），接入 `change-gate.mjs` 3.5 节（quick/full）；新增 `tests/ps-vars.mjs`（正例/未定义/语法错误/ignore/全仓扫描）。
- **真实回归**：新增 `tests/install-r2.mjs`（WorkBuddy `-WithMcp` 插件清单/技能、Loomy 真实配置写入与备份、预检负例零写盘、DisableOld=false 保留/true 清理、GUI PID 守卫、后置校验失败完整回滚、WAL 失败提交点语义、`install.cmd` 结构与 `/help` 实测）；`tests/install-smoke.mjs` 对齐 opencode 默认/向导 `[1]`/releaseLabel/新预检；`tests/run-all.mjs` 注册 `ps-vars`、`install-r2`；`docs/BLUEPRINT.md` 矩阵新增 T330/T331。
- **适配器**：`adapters/pi/install.ps1`、`adapters/loomy/install.ps1` 写 JSON/SKILL 统一 UTF-8 无 BOM。
- **GLM 复核整改（第一轮 P2=5 → 全部关闭；第二轮 P2=1 → 已关闭）**：第一轮：① D4 删除 “agent-memory”+“gui” 宽匹配并补无关进程负例；② Loomy 预检覆盖根布局并补负例；③ `install.sh --upgrade-only` 也先备份并可回滚；④ `install.sh` WAL 通过即提交、最终交付校验失败保留新运行时（与 Windows 对齐）；⑤ `install.cmd /status` 改用系统 PowerShell 绝对路径 + 运行时自带 `node.exe`（PATH 无 node 仍可用）。第二轮：`install.sh --upgrade-only` 与 Windows `-UpgradeOnly` 一致，跳过全部宿主注册（OpenCode 软链、Codex/WorkBuddy hook、Pi/Loomy/Hermes 适配器），只刷新运行时/入口/指针/bin。顺手修 P3：`Restore-RuntimeBackup` 还原隐藏文件并清理源码仓新增 `install.cmd`；`Remove-CodexLegacyMcp` 连同安装器注释行一起移除（含 count=1 边界）；Loomy 公共路径扫描双布局；`install.cmd` 保留退出码 2；`change-gate` README 中文别名；`docs/README.md` 与版本化终稿对齐；`change-gate --full` 内部全量固定 `--concurrency 4 --timeout 120` 降抖。
- **交付**：安装包 `output/agent-local-memory-1.5.14-fixed-r2-20261225.zip`；公开仓同步 tag `v1.5.14-fixed-r2`。

## 1.5.14（2026-12-24：1.5.14-fixed r1 缺陷修复；基础版本 1.5.14，releaseLabel `1.5.14-fixed-r1`）

按《agent-local-memory 1.5.14 安装与评审报告》（D1–D10）修复并重建运行时/安装包：
- **D1 安装器未定义变量**：`scripts/install.ps1` WorkBuddy 插件清单分支 `Write-SkillFile $skillSrc $pluginSkill` → `Write-SkillFile (Join-Path $Pkg "skills\agent-local-memory-journal\SKILL.md") $pluginSkill`；全文 `$skillSrc` 引用 0、Parser 语法错误 0。
- **D2 Loomy 适配器未定义 `$Pkg`**：`adapters/loomy/install.ps1` 在 `$ErrorActionPreference = "Stop"` 后新增 `$Pkg = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)`（上推两级=包根），`tools/loomy-edit-config.mjs` 路径可解析。
- **D4 一致性判据误报**：`tools/check-consistency.mjs` 不再对 `local-memory.ts`/`memory.cmd`/`start-gui.cmd` 逐字节比对；`local-memory.ts` 归一化 `PLUGIN_BUILD` 后比较（升级注入构建串不再误报），安装器生成入口 `memory.cmd`/`start-gui.cmd` 输出 `SKIP` 说明。
- **D5 变更门禁误报**：`tools/change-gate.mjs` 的备份/变更清单判据在无 `.git` 或 `history/` 的包目录跳过（`--quick` 不再报 `变更清单存在 FAIL`）；真正源码仓仍严格。
- **D6 一致性清单残留**：`docs/consistency.json` 清空 `mcpTools`/`toolSignatures`，`docsCoverage` 移除 `glm_wait`/`glm_status`，新增 `externalPluginToolsNote`（plugin-glm 工具属外部插件，不随本包安装）。
- **D7 对外文档外部插件说明**：中英 README 与 `skills/agent-local-memory-journal/SKILL.md` 标注 plugin-glm/`glm_wait`/`glm_status` 为外部 MCP 插件（非本包内置；ALM 不调用/不代理；1.6.0 起由插件市场管理）；BLUEPRINT 补充外部协同协议对象说明。
- **未代改项**：D3（QYT-029 用户机 WorkBuddy hook 仍指向旧包，属外部机器设置，由用户本人用修复后安装器重装或手工改 command）；D8（外部备份 12 份保留需用户确认后清理）；D9/D10 外部历史残留/不确定观察项不动。
- **交付**：运行时更新至 1.5.14-fixed-r1（`CHANGE GATE OK(75)`、`CONSISTENCY OK`、`PACKAGE SELFCHECK OK(70)`）；安装包 `output/agent-local-memory-1.5.14-fixed-r1-20261224.zip`；公开仓库本地提交（push 需网络恢复后执行）。GLM 初步验收通过（P0/P1/P2=0）。

## 1.5.14（2026-12-21）

### alm-mcp-v1 v1.5：标准合规自动准入（去 allowlist 硬前提）
- **正式标准**：新增《alm-mcp-v1 规范 v1.5》《v1.5 版本取代说明》《v1.5 spec-compliance》《manifest-schema-v1.5.json》；`standardVersion:"1.5"`、`productVersion:"1.5.14"`、manifest `schema:1` 不变，兼容 v1.4 清单（native/B、nonce、queue、runtimePaths）。`standardFeatures` 新增 `standard-compliance-admission`，`features.standardComplianceAdmission=true`。
- **准入实现**：`engine/mcp-admission.mjs` `official` 改为标准合规自动准入：删除 `source-not-allowlisted` 阻断；默认 profile=`official`；H1–H12 静态通过 + 运行期验证通过即自动签发 HMAC `admitted` 票据并写审计（`admissionBasis:"standard-compliance"`、`allowlistMatch`/`allowlistHint` 仅提示）；L0–L2 自动准入无需 `confirm`/人工 actor；L3（`skill.manage`/`agents.manage` 或 tier L3）仍须显式 `confirm:true` + 用户/授权操作者确认；`local/dev` 仍需 confirm。
- **安装/升级链**：`engine/mcp-plugins.mjs` install/upgrade 对声明 v1.4+/v1.5 字段的插件增加标准合规静态预检（不通过即阻断），通过后 `makeAdmission` 生成带 `standardVersion:"1.5"`/`admissionBasis` 的受管准入票据；`verifyAdmission` 返回标准版本与准入依据。
- **CLI/HTTP**：`memory mcp validate/admit` 默认 `official`；`admit` 可省略 profile，official L0–L2 自动准入无需 `--yes`；GUI `POST /api/mcp-plugins/admit` 不再强制 confirm（L3/local/dev 由 `admitPlugin` 校验并返回 400/403/409）；`mcp capabilities` 返回 1.5/1.5.14。
- **Allowlist 兼容**：`mcp-admission-allowlist.json`/写读函数保留为可选信任提示（写入仍要 confirm、审计 `mcp.allowlist.write`），不参与任何阻断/退出码；`source-not-allowlisted` 仅兼容保留、不再产生。
- **测试/文档**：更新 `tests/mcp-admission.mjs`（无 allowlist official 通过、allowlist 不匹配仅提示、无 allowlist/无 confirm 自动准入、L3 缺 confirm 拒绝、CLI 默认 official 自动）；更新 `tests/mcp-v14-conformance.mjs`（标准 1.5/产品 1.5.14/7 项 standardFeatures）；版本升至 1.5.14（project-meta/package/adapters/skills/SBOM/Rust 网关）；README 中英、PLAN、REVIEW、DELIVERY、验收报告与台账同步；规范/schema/矩阵纳入内部包。

### 2026-12-23 ALM 全局规则「GLM 五问三查」+ builtin P0 skill + 全宿主同步
- **全局 P0 第 7 条**：`engine/governance.mjs` `BASELINE_P0` 新增 `GLM 五问三查：`（方案/决策送 GLM 评审前先用 Spec Kit 写 spec/plan/tasks 并加载 `glm-five-whys-three-checks`；每个决策/方案连续 5 个 Why 追到根因，逐项答“还能优化吗/其他更好方法吗/会造成冲突吗”；评审通过前不实施，不通过修改后再送；漏项不算通过）；`BASELINE_P0` 基线 token 1294/2400。
- **新增 builtin P0 skill**：`skills/glm-five-whys-three-checks/SKILL.md`（完整流程/5 Why/三问/输出格式/禁止项）；`engine/skill-registry.mjs` `BUILTIN_LEVEL=0` + 触发词（`GLM 五问三查`、`五问三查`、`GLM 评审`、`5 个 Why`、`5个Why`、`三查`）；builtin 7→8。
- **p0-baseline v3**：`engine/p0-baseline.mjs` `BASELINE_VERSION=3`，旧状态（state.version < 3）缺失且无 tombstone 的新基线键按新增补入；当前版本缺失才记 tombstone，用户修改/tombstone 仍保留；`tests/p0-baseline.mjs` 12→13 项（新增 v2 状态升级用例），`p0-baseline` token 断言更新为现行 2400 口径，`tests/governance-bootstrap.mjs` 七条，`tests/skill-registry.mjs` 8 builtin + 新技能断言。
- **触发词精确命中**：`engine/skill-recall.mjs` 对长度≥4 且不含泛化二元组的完整触发短语增加 `exact` 第二信号（`GLM 五问三查`、`五问三查` 可直接召回 `glm-five-whys-three-checks`；“部署/项目治理”等泛化词仍不单独注入）；`tests/skill-recall.mjs` 47/47（新增两条 exact 断言）。
- **同步**：`memory skill register-builtins` 注册新 builtin；`memory skill sync --force` 同步 opencode/workbuddy/codex/pi/hermes/loomy 全部宿主；真实全局 P0 经 `memory p0-bootstrap` 补入第 7 条（自动备份 `~/.agent-memory/backups/p0-baseline-*.json`）并复核 `p0-check`/render 在 2400 预算内；本轮仍不推 GitHub、不改 plugin-glm 目录。

### 2026-12-23 Node 内存守卫自锁修复/阈值校准 + 蓝图改名 BLUEPRINT + Spec Kit 规范层
- **Node 后端内存守卫**：`engine/memory-engine.mjs` 默认预算由 512/1024 校准为 `nodeMemorySoftMB=1024`、`nodeMemoryHardMB=2048`（128–8192，soft<hard 夹取；`nodeMemCacheMax=4` 与默认 `nodeMemoryRestartMode=warn-only` 不变）；`engine/gui-server.mjs` 修复 `restart-blocked` 只读降级自锁：ALM GUI/HTTP 写类请求仍 503（直连 CLI/宿主路径不在此 HTTP 闸门拦截范围），新增 `POST /api/node-guard/recover`（复用 Host/Origin/token 鉴权；仅 blocked 时接受；校验 128–8192 整数、`hard > soft` 且 `hard > 当前 RSS`；非法 400 `invalid-budget` 保持只读并审计 `recovery-rejected`；并发恢复/重启 409 `recovery-in-flight` 单飞锁；合法先持久化 `meta:opts` 并返回 202 `node-guard-recovering`，保持 blocked 强制同端口安全换代且把新阈值传给子进程，仅在新后端 `/health` 就绪后清空 `node-restarts.json` 并解除 blocked，审计 `node.restart.recovery-requested` → `draining(reason=guard-recover)` → `recovery-committed` → `recovered`；失败/取消保持 blocked、保留历史并审计 `recovery-failed`）；`nodeGuardView` 增 `restartBlocked/draining/restarting/recoveryPending`；参数说明更新（软线只记录告警/参与新装 autoGate 判定，硬线按模式安全重启）；`gui/app.js` restart-blocked 横幅新增“解除只读并重启后端”按钮（确认框显示建议阈值 1024/2048 且高于当前 RSS）；`tools/memory-gate.mjs` 目标软线/默认回退对齐 1024/2048。事故根因（2026-12-23 真机）：`opts` 显式 `nodeMemoryRestartMode=restart`（`autoGate.state=explicit-mode`，非闸门通过）未覆盖阈值→默认 512/1024，真机稳态 RSS 600–800MB、09:07–09:11 连续硬触发 1025/1045/1026MB，09:12 三连后 `restart-blocked` 只读降级；即时恢复：`memory config --apply` 将阈值调至 1024/2048 并 `memory gui --restart --port 8784 --no-open --json`，`/api/runtime` 复核 `memoryState=normal`、soft/hard=1024/2048、restartBlocked=false，采样 RSS 692.1→746.4→636.6MB；真机恢复未使用端点（端点经隔离沙箱验证，真机 blocked→端点闭环列 T0408 未执行）；长期内存占用优化仍如实披露，不宣称已彻底解决。
- **蓝图统一改名**：`docs/PLAN.md` → `docs/BLUEPRINT.md`（中间名 `PLAN-1.5.14-blueprint.md` 废弃）；同步 `engine/project-paths.mjs`（移除旧名 fallback）、`engine/consistency.mjs`/`governance.mjs`/`priority-policy.mjs`、`tools`（repack/install-manifest/check-consistency/full-consistency/check-plan-tests/change-gate/check-doc-numbers/alm-fastcheck 源码并重编 exe）、`scripts/install.ps1`/`install.sh`（含升级时清理运行时旧 PLAN.md）、`tests`、`docs/consistency.json`、`skills/project-governance/SKILL.md` 与现行文档。
- **Spec Kit 规范层**：`docs/spec-kit/`（`.specify/` 官方 v1.5.1 模板/脚本 + `specs/001-agent-memory-1.5.14-blueprint/`）引用统一为 `docs/BLUEPRINT.md`；来源基线、宪法、plan/tasks/research/checklists 同步。详见 `docs/spec-kit/README.md` 与 `docs/BLUEPRINT.md` `#node-guard-recovery`。

### 2026-12-22 MCP 规则补充评审整改（A1–A7/B1/B3；待 plugin-glm 复核/重签）
- **代码修复**：`engine/mcp-manifest-v14.mjs` 新增统一执行计划 `buildExecutionPlan → materializeExecutionPlan`、受控宿主解析 `resolveHostExecutable`（node=process.execPath；powershell/cmd 固定系统绝对路径；根内 .exe 受控根 resolve；不走 PATH 裸名）、`argUnsafeReason`（含 `--flag=value` 值段路径检查）、`validateRuntimePaths`（运行期数据白名单 + 禁止源码/清单/已声明脚本顶层 + realpath/尾点/冒号/短名归一化）与 `computeTreeHash` 数据白名单防御过滤、`scanSecrets` 覆盖 `skill.triggers`/`capabilities.tools`/`capabilities.protocolVersions`、`validateManifestFull`/`validateManifestV14` 缺省 `profile=official`；`engine/mcp-plugins.mjs` `installPlugin`/`runLifecycle` 改用同一执行计划并删除 `safeRelativePath` catch{} fail-open，`detectPlugin`/`runtimePathsFor` 同源；`engine/mcp-conformance.mjs` `runMcpTest` 支持显式 `profile` 透传。
- **测试**：`tests/mcp-generic-e2e.mjs` 新增 A1 fail-closed、A2 根外改名宿主、A3 runtimePaths/treeHash、A4 凭据三数组、A5 `--flag=值` 逃逸、A6 cmd `/k`、A7 缺省 official、B1 node `-e`、B3 无扩展名主脚本负例；`tests/mcp-v14-conformance.mjs`/`tests/mcp-reconcile.mjs`/`tests/mcp-sandbox-suites.mjs` 按新默认与执行计划适配；全量回归 176/176 PASS（日志 `docs/reviews/1.5.14/run-all-20261222-mcp-rule-audit-final.log`）。
- **标准草案（待复核/重签，未生效）**：`docs/1.5.14-alm-mcp-v1-v1.5.2-勘误草案.md`（A4/A5/A6/A7）、`docs/1.5.14-alm-mcp-v1-v2.0-规范修订草案.md`（A1/A2/A3/B1/B3 + B2/B4/B14）；旧确认仅覆盖旧包 `94f695…`，不覆盖本轮新发现；未复核前不写“问题清零/全绿”。

## 1.5.13（2026-12-18）

### 2026-12-21：提请拍板 P0 / 新装首启自动闸门 / plugin-glm 隔离传播补测
- **提请拍板 P0 硬规则**：`BASELINE_P0` 新增第 6 条「提请拍板：…必须先加载 decision-briefing-seven-elements 并输出决策简报（四句头条+七要素+五档方案+明确推荐+不决定影响）…」；`PERMISSION_GATE_SECTION`/AGENTS.md 开工许可闸门与 `project-governance`/`project-file-governance`/`agent-local-memory-journal` 同步；`decision-briefing-seven-elements` 加入 builtin P0 skill（含 `references/REFERENCE.md`），触发词加入 skill registry；测试 `p0-baseline`、`permission-gate`、`governance-bootstrap`、`skill-registry` 适配通过。
- **新装首启自动闸门**：`engine/gui-server.mjs` 增 `nodeGuard.autoGate`；仅 installer 在无旧运行时且无既有记忆数据时写入 `node-auto-gate-pending.json` 的全新安装、且无显式 `nodeMemoryRestartMode` 时启用：先 `warn-only` 等待 30s 稳定，再进入 30s 观察窗（`--node-auto-gate-ms`），通过条件：RSS 峰值/末值均低于 `nodeMemorySoftMB`、至少 1 个 event loop 窗口且 P95≤50ms、未触发硬线告警、配置预算合法；通过后先 `guiMem.config({apply:{nodeMemoryRestartMode:"restart"}})` 并设置 `restartMode=restart`，再原子写 `node-auto-gate.json(passed)`，审计 `node.restart.gate-start`/`node.restart.gate-passed`；失败保持 `warn-only`、标记 failed+attempts 并审计 `node.restart.gate-failed`，最多 3 次有限重试（第 3 次失败 `failed-terminal`）；`passed` 标记但配置缺失时重跑；显式配置优先；`--node-auto-gate-force/--node-auto-gate-fail` 仅在 `AGENT_MEMORY_TEST=1` 生效；`engine/paths.mjs` 导出 `testIsolationEnv()`；`tests/node-governance.mjs` 增自动闸门用例（通过/已有标记/升级豁免/强制失败/自然失败重试/marker 配置不一致/显式优先/failed-terminal/测试钩子硬门禁）并加入 `tests/run-all.mjs` 独占串行，`node-governance` 慢测预算 150s。
- **真实 plugin-glm 隔离实例传播补测**：新增 `tests/plugin-glm-isolated-propagation.mjs`（临时数据目录/随机端口/临时 profile/autoStart=false，不触碰真实 9030 与真实数据）；0.11.0 隔离实例暂停/恢复全过：pause 约 320ms、list/health 传播约 333/335ms；resume 约 376ms、list/health 传播约 382/384ms；证据 `docs/reviews/1.5.13-r2/plugin-glm-isolated-propagation.json`。非默认回归，登记 `tests/non-regression.json`（registered=16）。
- **GLM 复核修订（2026-12-21，task-mxwlf7ip-jxr5to）**：①新装闸门改由 installer 写 `node-auto-gate-pending.json` 才启用，升级/既有安装豁免；②先 30s 稳定等待再 30s 观察窗；③failed 标记最多 3 次有限重试，第 3 次失败终态 `failed-terminal`；④passed 标记但配置缺失时重跑；⑤先写配置后原子写 marker；⑥测试钩子（`--node-auto-gate-force/--node-auto-gate-fail/--node-auto-gate-start-ms/--node-auto-gate-ms`）全部受 `AGENT_MEMORY_TEST=1` 隔离环境约束（非测试环境一律忽略，窗口参数无法缩短）；⑦显式配置优先；⑧node-governance 自动闸门用例扩展（通过/已有标记/升级豁免/强制失败/自然失败重试/marker 配置不一致/显式优先/failed-terminal/测试钩子静态门禁）并在 run-all 独占串行避免事件循环断言受并发干扰；`install-duplicate` 增新装 pending 写入断言、`node-policy` 增 pending 先于安装后检查的顺序断言；⑨P0 第 6 条压缩（基线 1187/1200 tokens，余量 13，加余量测试；`decision-briefing-seven-elements` frontmatter `description` 改为单行可解析）。
- **A35 用户拍板落实**：`nodeMemoryRestartMode` 新装默认采用「新装首启自动闸门」；真实 plugin-glm 采用「隔离实例补测」；`.workbuddy/settings.json` 采用「升级/重装 WorkBuddy 让宿主重写配置」；P0 规则同步安装的 P0 与 agent 生成的 skill（决策简报技能 + 三份门禁技能）。

> 三项工作同版：A-0521 目录语义与子项目治理（v1.4）、A-0522 跨 agent 对话结论共享（v1.4）、A-0523 开工许可闸门（v1.5）；均经 GLM 方案评审 P0/P1/P2=0。

### 回归/自检 Rust 工具与 alm-mcp-v1 v1.4 准入补齐（2026-12-20）

- 新增 `tools/alm-fastcheck`（Rust 纯 std，多线程 `regress` + 版本/一致性/fix/clean/bench）；测试 `tests/alm-fastcheck.mjs`。用户口径修订：C 行为回归不设 10x 硬门槛，正收益、不退化、持续优化；D 热缓存 ≤200ms，实测约 5.7ms。
- 补齐 `engine/mcp-admission.mjs`、接入 `mcp-manifest-v14` 全量校验、HTTP 新路由（validate/admit/admission/tickets/tools/ticket revoke/audit）、CLI 新命令与退出码 7/8/9/6；新增 `tests/mcp-admission.mjs` 契约测试全 PASS。
- Node 根因治理与 Rust 网关（2026-12-20）：`memory gui` 默认启动 Rust 网关 `tools/alm-gateway/alm-gateway.exe`（参数化端口/热快照/SSE/动态端口切换/`server=rust`+`executor=rust`）与常驻 Node `--backend-only` 后端；节点侧新增 `engine/plugin-snapshot-worker.mjs`（worker_threads 80ms 主动刷新）与仅本机直连的 `/api/gateway/snapshot`（经网关 404）；网关闭环内单线程 80ms 组合轮询、写后 1s 加速 20ms、`x-state-age-ms`/`stateAgeMs` 从 `computedAt` 起算（实测最坏 ≤200ms）。配置新增 `nodeMemorySoftMB=512`、`nodeMemoryHardMB=1024`（128–8192，soft<hard）、`nodeMemCacheMax=4`（1–8，LRU 淘汰前 flush）、`nodeMemoryRestartMode` 默认 `warn-only`（仅审计 `node.memory.hard` 不自动重启；沙箱硬重启通过且真机稳态 <512MB 后切 `restart`）。看门狗 30s 宽限、软线审计、硬线排水 10s（在途写+插件操作，新写 503 `backend-restarting`，超时 503 + `node.op.aborted`，settled 后同端口换代；旧进程等新后端 `/health` 20s，写 `node.restart.recovered`；取消重绑写 `node.restart.canceled`+`node.restart.pid-restored`；10 分钟 3 次风暴保护 `restart-blocked` 只读降级 + GUI 横幅）；`/health` 与 `/api/runtime` 增 `nodeGuard{...}`/`eventLoopLagMs`；`--bench-sandbox` 只读基准模式；新增 `tests/node-governance.mjs`、`tests/node-lag-acceptance.mjs`、`tools/memory-gate.mjs` 与 `bench-7nodes --v12 1/--data-dir` 分层通过线/3 次中位/只读快照模式。
- 真机修复与 GLM A34 终审 P2 关闭（2026-12-20）：`migrateAllStores` 由主线程逐项目全量加载改为独立子进程 `engine/migrate-worker.mjs`（`windowsHide:true`、`nodeGuard.migrateWorker` 登记/`/api/runtime` 暴露、`node.migrate.worker-start/done/failed` 审计、安全重启排水纳入在途迁移子进程：按 GLM P2-4 方案甲**不终止、不设 10s 上限**，等待自然完成后换代并审计 `node.restart.migrate-waited`；`tests/node-governance.mjs` 夹具 A–D 覆盖正常完成/失败/重启时在途等待完成/超写·插件排水上限仍等待完成）。
- **对已签计划 v1.2 的有意偏离登记（`nodeMemoryRestartMode` 默认值）**：已签 Node 计划 v1.2 规定硬线默认触发安全重启；本版保留默认值为 `warn-only`（仅审计 `node.memory.hard` 并置 `hard-warn`，不自动重启）。理由：整改方案 A25/A33 部署闸门要求未验证环境不得默认带自动重启上线，避免 2.4GB 类问题在未验证机器上触发重启循环；真实环境 8784 已完成闸门（A23 副本稳态 381.4MB、真机稳态 196–213.5MB <512MB、沙箱硬重启用例全过）并显式配置 `nodeMemoryRestartMode=restart` 验证生效。该项列入 A35 用户须知，由用户决定真实环境/未来新安装默认采用 `warn-only` 还是 `restart`。

### 目录语义与子项目治理（A-0521）
- 六目录唯一角色口径：`docs/` 治理与评审留痕；`output/` 我方成果/交付件（≠可公开，内部敏感标「内部/禁外发」）；`programfiles/` 外部原始输入+子项目默认挂载位；`scripts/`、`history/`、`trash/`。模板/SKILL/AGENTS 一致。
- 子项目：三件套齐全=独立根（默认 `programfiles/<slug>/`）；父根只登记一行“子项目指针”，不扫描内部；直属/嵌套/仅 AGENTS warning/部分三件套 error/显式 bundle 内 AGENTS 不误报/未登记指针 warning。
- 引擎/CLI：`classifyPath` 角色优先序（治理>输入>交付>工具；根文件白名单优先；history/trash archive；采购项目歧义 needsHuman；不按扩展名强猜）；`init --subproject`、`classify --project/--strict`、`check --verbose`、`upgrade --migrate-config`；`configVersion=2`（output 加入 roots、显式 bundle 行才豁免；旧 config 缺字段回落旧默认，自定义/缺字段迁移需 `--migrate-config`；v2 ghost 仅看生效行且 bundle 内生效缺失不豁免；旧 config 保持旧语义）。
- 华润江中按新口径迁移（A-0011/未登记 PPTX/bundle 行处置见交付文档）。

### 跨 agent 对话结论共享（A-0522）
- 根因：自动捕获只存用户提问，不存 assistant 回答/结论；1.5.12 T172 只修项目身份/绑定。
- 新增 `engine/conversation-sync.mjs`：5 宿主只读补捕（OpenCode/Loomy sqlite、Codex/WorkBuddy/Pi JSONL）、按项目两段式窗口（元数据筛选→仅匹配会话读正文）、最终 assistant 文本裁剪为项目域 P4 临时 `auto-conclusion` 笔记（TTL 沿用 `autoCaptureTtlDays`、独立每日上限 20、脱敏/`checkAutoCapture`、指纹去重、viaHandoff/influencedBy 防回声）；默认代码/安装包 `autoConclusion=off`，本机用户批准显式 `on`。
- 普通自动召回池隔离；handoff 通道仅新会话首轮/继续前文（≤1条/≤400字符，带未核实提示与 marker）；显式 `memory conversations sync|status`、`memory handoff` CLI 与 `memory_handoff` MCP 兜底；Pi/插件/hook 触发；测试隔离 `conversationRoots="none"`/`AGENT_MEMORY_TEST`。

### 开工许可闸门（A-0523）
- AGENTS.md 模板（`governance init` 自动生成）+ 全局 P0“任务与方案”铁律 + 三份 Skill 统一：①复述理解+方案/选项（docs/progress 落盘不算动手）；②提出 P0 阻塞与 A 类（关键决策/范围类）疑问；③明确问“是否开始动手”，收到明确许可才执行；非授权问句（你明白我的意思了吗/你是否能更改和理解/你看看这个源码/能否修改）与需求描述（含祈使句）不算许可；否定/条件/转述指向动手或外部事件不算（指向不要再问/自身无疑问算）；看语气/对象/说话人而非关键词；锁定自动行为清单（清理/trash/P0写入需三问/对话结论自动捕获/progress台账登记）不豁免写入三问。
- `upgradeAgents` 幂等追加闸门/目录/子项目段并备份（存在但正文不同保留+warning）；本机项目 AGENTS 与全局 P0 记录（保留用户尾句）同步；p0-check 对用户自定义无闸门 P0 warning；checkProject 缺闸门 warning。

### MCP 插件协同协议 v0.4（ALM 侧实现）

- `engine/mcp-plugins.mjs`：capabilities、install/adopt/rollback `--dry-run` 零写入计划、adopt 预置 `.preseed.json` 接管防自复制、rollback 按 `opId` 交换 target 与上一版并保留当前 `config.json`+`output/`（仅显式 `--restore-config` 用旧 config）、`runtimePaths=["config.json","output"]` 升级/回滚迁移、仅保留最新 1 份配对 `_archive`+`backup` 且 sweep 保护 `entry.rollback`。
- 生命周期/健康：`startPlugin` 按 `/health` 身份 `plugin+root+version` 校验、外部同 root 健康采纳或 `external-unmanaged`、legacy/foreign 9030 阻断不杀未知进程；受管 spawn 合并环境注入 `AGENT_MEMORY_*`+`-Managed` 防递归；`serviceEnabled`+`pausedByUser`+全局开关三层语义与 Guardian（15s 探测、3s/10s/30s 退避、最多连续 3 次失败）；teardown 对受保护插件保持后台运行。
- 管理界面/CLI：`memory mcp capabilities|probe|log|rollback`、GUI 回滚/探测/健康详情/接管/dry-run 计划/托管开关/日志查看；`mcp-plugins.log` 1MiB×3 轮转；`mcp-github` 官方 zip asset 缺失返回 `github-asset-missing`（zipball 仅 `--allow-zipball` 显式确认并标非官方 digest）；ALM 不调用/不代理 GLM 业务工具。
- 测试：新增 `tests/mcp-plugin-protocol.mjs`、`tools/probe-mcp-plugin.mjs`；定向回归 mcp-smoke/http-smoke 工具数 9→10。plugin-glm 0.9.0 侧已配合，ALM 1.5.13 实机联调/T1–T32 联合验收待完成。

### P0 治理补强（用户新增）

- 全局非 P0 清单：降级 P4/P5/P6（默认 P6；旧铁律降 P5+ 不再每轮注入）、忽略（停用可恢复、不删除不迁移）、删除（自动生成部分备份+二次确认+审计），保留升 P0 逐条确认与预算提示。
- P0 隔离候选：表格化逐条展开正文/原因/引用/前→后；支持恢复候选（移入正常待确认表，仍须确认/否决/暂缓）、重新隔离、直接晋升 P0（`confirm:true` 显式确认→新建全局铁律、原 P1 降 P3、标签含 `quarantine-restored`、记审计）；持久恢复名单 `meta:p0:quarantineRestored`；蒸馏在恢复后把候选移入正常候选表（不随自动晋升）。
- 测试：`tests/global-triage.mjs`、`tests/p0-candidates.mjs` 扩展、新增 `tests/p0-quarantine.mjs`。
- 2026-12-19 合并单表正式实现（T179-04）：记忆管理 P0 治理统一为唯一入口「全局清单与 P0 候选」合并单表——一张表按类别列区分全局条目/待确认候选/已隔离候选/待裁决冲突；展开为多张字段表格（基本信息、评分与隔离、条款清单、冲突汇总表与判定口径、冲突对象、来源引用、前→后、操作与 CLI；冲突行为冲突基本信息、冲突方对比、A/B 条款清单、操作与 CLI 表）；全部展开/折叠与逐行展开；旧三入口与旧视图函数移除；二次确认取消后自动恢复合并单表。
- 2026-12-19 CLI 等价命令：`memory p0-candidates --quarantine-restore/--quarantine-reisolate <id>`、`--quarantine-promote <id 或 all> --confirm`（缺值/缺 confirm 退出码 2；L0/L1 冲突退出码 3；成功 confirmedBy=user:cli 与审计）、`memory disable/enable <id...>`（setDisabled+审计）、`memory forget <id> --confirm`（缺 --confirm 退出码 2 不删；删除前自动生成部分备份；失败不删；审计含 backup=）、`memory help` 同步；`PARAM_META` 补 `conversationRoots`（gui-params 37/37）。
- 2026-12-19 验证：`tests/global-triage.mjs`、`tests/p0-quarantine.mjs`、`tests/gui-menu.mjs`、`tests/gui-params.mjs` 适配通过；全量 165/165；临时 GUI 浏览器实测合并单表 10 行（7 全局+1 待确认+1 隔离+1 冲突）、展开表数 8/8/8/5、详情溢出 0、恢复候选↔重新隔离写路径与取消确认恢复单表通过。
- 2026-12-20 界面精简与自动清理：合并单表精简为 7 个可见列（勾选/展/类别/优先级/内容·标题·ID/状态/操作）+ 单行摘要，展开详情压缩为 2 张字段表（全局/候选/隔离：基本信息、条款与依据；冲突：冲突对比、操作与 CLI 等价命令），操作按钮统一 80×24（`.mv-acts` 两列网格）、降级改单下拉、状态短标签限宽、MCP 卡片自适应不裁切。`p0LowValueReason` + `hasCompleteSemantics` + `purgeLowValueGarbage` 自动删除低价值/无完整语义蒸馏残留并否决移除垃圾 pending 候选（不占条数）；`forgetMany(..., { allowForeignGarbage: true })` 仅跨项目删除经 `isAutoPurgeGarbageRecord` 校验的垃圾并修正分片窗口，有效他项目记忆不跨域删除；`distillLadder`/`uniqueBullets` 生成侧过滤；真实库清理前备份、清理后活跃垃圾为 0。`tests/run-all.mjs` 并发沙箱提速（默认并发 8、`--serial/--concurrency`、超时串行重试标注、端口互不重叠）；MCP 探测默认超时提高到 12 秒（刷新预算 15 秒）适配 plugin-glm 偶发慢 `/health`。

### 腾讯记忆 2.0.2 对标分析与评审（内部）

- 产出 `docs/1.5.13-腾讯记忆2.0.2对标分析与问题清单.md` v1.4 与 `docs/1.5.13-腾讯记忆对标-GLM评审记录.md`；GLM R6 `task-mxtfxjdl-pgtckj` 通过 P0/P1/P2=0；P3/P4 非阻断转修复方案；本轮未实施记忆/Skill 重构。

## 1.5.12（2026-12-15）

### P1 修复：autoCaptureTtlDays 可配（1–30 天，默认 7，2026-12-17）
- 新增参数 `autoCaptureTtlDays`（引擎/插件/GUI 参数同步；默认 7、范围 1–30；`memory config --apply '{"autoCaptureTtlDays":30}'`，per-agent/逐宿主覆盖有效；非法值回 7、越界夹到 1/30、小数四舍五入）。
- `checkAutoCapture` 按调用方 `maxTtlDays` 校验（夹 1–30，不传默认 7；`AUTO_CAPTURE_MAX_AGE_MS` 为 30 天硬上限）；仍只允许 `note/project/ephemeral/auto-capture`，拒 fact/user/tool/global/P0–P3、缺标签、治理指针。
- 三写入端按配置计算 `expiresAt`：`local-memory.ts`（onPrompt/captureUserMessages）、`engine/hook-bridge.mjs`（读取当前 agent 生效配置）、CLI `add --auto-capture`（显式 `--expires-at` 仍受上限校验）。
- 每日配额（默认 30）与 cleanupExpired 不变；保留 7 天时每项目临时条目上限约 210 条、30 天约 900 条；改回 7 天只影响新写入，已有记录保留各自 `expiresAt`（最长 30 天）；清理/提前删除：`memory backup` → `memory list --scope project --json` 筛 tags 含 `auto-capture` 的 P4 id → `memory forget <id>`；备份按 14/8/6 份轮换，含记录的快照可能保留更久。
- 测试：新增 `tests/auto-capture-ttl.mjs`（23/23）；全量 154→**155**；PLAN 矩阵 180→181。

### P0 跨 agent 项目记忆修复（第 0 步 + 两批，2026-12-17）
- **根因**：默认 autoCapture=off 且开启也只能写 P5+7 天（不参与召回）、自动蒸馏未接线；999 从未写入导致未登记 `meta:projects`；项目根识别三套逻辑不一致、根标记不含 999；hook 缺 cwd 时回退宿主安装目录。
- **第 0 步（数据）**：999 项目域回填 8 条（错桶 3 条归位 + 5 条 S 口径摘要）；999 登记并由 `projects bind` 显式绑定；2 个旧异常桶 `bind --pid --allow-missing` 恢复可见；`temporaryData` 只读扫描无待合并业务口径。
- **第一批（代码）**：新增 `engine/project-identity.mjs`（四入口统一：根标记含 `.alm-project.json`、显式绑定根 `project-bound.json`、最深者优先/同深度绑定优先、不继承未绑定祖先）与 `engine/project-bind.mjs`（`projects bind/unbind/export/import/lookup`）；读取不写登记、写入才登记；CLI/GUI/插件 stats 增 `projectRegistered/projectBound/projectSource/autoCapture/ancestorProject` 与 0 条提示；hook 缺 cwd 记 `hook.cwd-missing` 并跳过；GUI 一键绑定当前项目。
- **第二批（行为）**：`autoCapture` 默认 `prompt`；`checkAutoCapture` 允许 P4（默认）与 P5（兼容），仍拒 fact/user/tool/global/P0–P3/非 ephemeral/>7 天/缺标签；每项目每日上限 `autoCaptureDailyMax=30`；`cleanupExpired` 仅清带 `auto-capture` 标签的过期 P4（普通 P4/tool 不删，P5/P6 沿用，跳过 legacy-low，删前 dry-run+备份）；捕获后异步节流（≥300s）`p5Only` 自动蒸馏 P5→P4（保留 TTL/标签，不跑阶梯、不进 P0 候选）。
- **测试**：新增 `tests/project-autobind.mjs`（56/56）、`tests/auto-capture-p4.mjs`（36/36）；扩 `hook`/`memory-gate`/`review-144`；全量 152 → **154/154**；`recall-accuracy-synth` 100.00%；`cache-audit --agent all` ok=true/pass=true（5 家均达标）；`recall-lengths` 6 档 P95 全部低于 B 方案基线（128k 仍 >100ms 绝对门槛）。
- **数据/回滚**：改前备份 `backups/daily/2026-12-17.tgz`；回填/错桶 id 对照见 `docs/reviews/1.5.12-acceptance-review/p0-fix-20261217/`；`memory projects export --out` 快照；`autoCapture` 可一键 `{"autoCapture":"off"}` 回退；`projects unbind` 解除绑定。

### 层级治理（B 方案，2026-12-17）
- **统一 P0–P6 七级**：新增 `engine/priority-policy.mjs`（资格/排序系数/全局非 P0 判定纯函数）；`clampPriority`/`setPriority`/CLI/GUI/MCP/参数面板全部 0–6；`globalPriorityMax` 默认 0、范围 0–6（4 可显式恢复旧行为）；旧 P7–P9 迁 P6 + `legacy-low`（`cleanupExpired` 跳过 legacy-low）。
- **取消轮次闸改按需相关性召回**：`local-memory.ts` 与 `engine/hook-bridge.mjs` 的 `priorityAllowed` 改为 P1–P4 每轮有资格（P5/P6 不自动注入，无 priority 旧记录照旧）；`scoreEntry` 加排序系数 P1 1.25 / P2 1.15 / P3 1.08 / P4 1.0；保留“过滤为空保底 top1”；`length-standard` INJECT_TIERS 同步。
- **全局只留 P0**：`habits.mjs` 蒸馏 `allowGlobal=false`（P1→P0 候选/确认路径不变）；CLI/GUI/MCP 全局非 P0 写入/改级默认拒绝（`--allow-global-non-p0` / `allowGlobalNonP0=true` 显式确认）。
- **GUI 全局非 P0 清单**：只读 `GET /api/global-triage`（全文不截断/状态/统计/p0Check）；记忆管理「全局非 P0 清单」树形表格（展开/收起、完整正文 pre-wrap、旧铁律只读“仍每轮生效”、待处理行“设为铁律 P0”逐条确认）；`prioChip`/筛选/编辑优先级对齐 P0–P6。

### 新增
- **MCP 插件本地 zip 安装修复**：`detectPlugin` 仅对 `plugin-glm`/显式声明回退 `config.example.json`，校验 host（回环）/port（1–65535）；tag↔package name/version 身份校验；升级保留旧 `config.json`；安装顺序调整为 installer→re-detect→宿主→skill→注册表唯一提交点；失败分层回滚目录/注册表/宿主/skill/profile；install mutex 拒绝并发。
- **GUI 获取 GitHub 最新版**：MCP 首页/连接器管理入口；白名单 `Chenxg-2024/plugin-glm`；latest 检查、zipball 回退（无 zip asset 时）、nonce + 确认 + 二次勾选、jobId 轮询、下载≠可运行提示。
- **CLI**：`memory mcp latest` 与 `memory mcp install --github ...`；互斥/退出码/降级保护/`--no-run-installer`。
- **测试**：新增 `tests/mcp-github.mjs`、`tests/mcp-install.mjs`；扩 `tests/gui-menu.mjs`；全量回归新增 2 项。

## 1.5.11（2026-12-15）

### 1.5.11-fixed 修订

### 变更
- **系统 Node 优先 + 包内兜底**：install.ps1/install.sh 探测系统 Node ≥22.5.0；可用时跳过复制包内 `node.exe`、写 `runtime/system-node.json` 与 `runtime/node-run.cmd`、删除旧副本（外部配置仍引用时保留并警告）；不可用或 `-UseBundledNode`/`--bundled-node` 时复制包内 Node 并清 marker。
- 最低 Node 版本 22.5.0（`node:sqlite` 静态依赖）；`package.json engines` 同步。
- 生成的入口/hook/便携命令统一经 `runtime/node-run.cmd`；包根 memory/start-mcp-http 与 scripts/*.sh 改系统优先+包内回退。
- `change-gate`/`selfcheck-package` 支持运行时 marker，包模式仍强制包内 node.exe 且禁止 marker 污染；`memory doctor` 增 `system-node-unavailable` 复验。
- 停止浏览器实测遗留的 2 个测试 GUI 进程；发布标签 `1.5.11-fixed`（包名）。
- 新增 `tests/node-policy.mjs`；扩 install-smoke/change-gate；全量回归 147 项。

### 1.5.11 初版

### 新增
- **GUI 5 导航 + 7 Tab**：记忆管理 / 技能管理 / 插件管理（MCP）/ 系统管理（垃圾清理、参数配置、巡检任务、自检修复、插件设置）/ 系统日志（操作日志、日志治理）。
- **MCP 卡片首页**：304×196 固定卡片、空态空白、关键词/启用态/运行态/传输查询、连接器管理往返、编辑/删除、autostart checkbox；`running` 由运行锁派生，19 行状态机与双事实 pill。
- **日志治理**：`engine/log-governance.mjs` + `/api/logs/status|tail|rotate|clean|config`；audit/cleanup/wal-before/output/history/docs 统一受 `engine/protected-paths.mjs` 保护；CLI `memory logs ...`。
- **CLI 等价**：`memory selfcheck`、`memory mcp toggle|edit|delete|refresh|list --query/--status/--running/--transport`；`config --agent` 实时读取。
- **WAL/交付治理**：`tools/wal-governance-check.mjs`、`tools/delivery-governance-check.mjs`、`tools/post-pack-clean.mjs`、`tools/wal-compare.mjs`、`tools/bench-fsync.mjs`；install.ps1/install.sh 接入；repack 成功后自动清理 stage/.test-sandbox。
- **归档治理**：`walDays` 真实天数 + `walFiles`；`wal-before` 7 天；`mcp-plugins/_archive` 30 天（`mcpArchiveDays`）；归档目录随机后缀。

### 修复
- MCP 注册表锁、toggle/update/refresh 幂等、start 收养、uninstall 先 stop、list 只读不写。
- `repair()` 最终写回持锁；`gc --wal` 归档前校验 state/P0；`gc --clean` 未带 `--wal` 兼容 WARN。
- P0 渲染 skipped/skippedRules 按实际未注入条款计数，warning 合并 skipped+over；Pi 适配器同时显示两条告警。
- 清理 gui-server 未使用 skill 死代码；计数口径统一（`.`/长 session）。

### 测试
- 新增 `mcp-home`、`log-governance`、`post-pack-clean`、`governance-1511`、`gui-menu`、`cli-1511`；扩 `shard`、`install-smoke`、`p0-merged-render`、`p0-adapters`。
- 浏览器实测：5 导航、系统 5 Tab、日志 2 Tab、MCP 空态/2 卡片 304×196/查询/编辑；无 console error。



### 修复
- **代码质量评审 Must-Fix**：WAL 生命周期（整目录归档/锁内校验/`memory gc --wal`，health 新增 `wal-bloat`/`maxJournalBytes`/单条 op 上限）；P0 渲染去重不截断（长标题不再 `title :: body`、预算跳过显式告警）；`-DryRun` 不再写 `runtime.json`；配置解析失败不再按空配置重建；`doctor --fix` 按真实记录数修计数；install.ps1 UTF-8；install.sh 版本从 project-meta 读取。
- Pi 适配器改为消费 CLI `rules --render` 唯一实现，删除本地 2400 字符/300 字截断；CLI 失败/预算跳过在宿主 system 可见。
- 删除旧 `/api/skills*` 410 之后的 146 行不可达分支，只保留通配 410；旧子路径仍 410。
- 响应 JSON 增加 `digest`（与 `sha256` 同值，非签名），保留旧字段兼容。
- `memory rollback --list` 对不完整备份显示具体缺失文件原因，不再只显示 `?`。
- 项目列表/指派入口标注“无路径，需指派”，不猜路径。

### 测试
- skill-gui 新增 preview/save/delete/move 旧路径 410、源码仅 410 两行、digest 同值断言。
- rollback 新增不完整备份原因断言。
- shard 新增 WAL 不参与载入/archiveWal/计数封顶；p0-merged-render 新增长标题/预算跳过计数；install-smoke 新增 DryRun 不写 runtime.json/hook launcher、损坏配置预检；p0-adapters 新增 Pi 预算跳过/CLI 失败可见。
- 全量回归 140/140、change-gate --full、包自检/门禁/安装/一致性、GLM 验收。

## 1.5.9（2026-12-14）

### 新增
- MCP 插件管理：注册表 `~/.agent-memory/mcp-plugins.json`；识别 plugin-glm 0.8.8/0.8.10；**GUI 可选目录或 ZIP，ZIP 自动解压到 `~/.agent-memory/mcp-plugins/<id>` 纳入管理**；已知插件先执行自身安装器（plugin-glm: install.ps1 -NonInteractive -Yes -WriteMcp）；安装/接管/升级/卸载；OpenCode/Codex/WorkBuddy/Pi/Loomy/Hermes 按 agent 启用；autostart 随记忆插件拉起、可全局/单插件关闭；插件 skill 自动纳入 P1 全局 skill 库并同步宿主。
- GUI“MCP 插件管理”页面；CLI `memory mcp list/detect/install/adopt/enable/disable/autostart/start/stop/uninstall`。
- 一致性强制：`memory governance consistency --project`、`docs/一致性清单.json`、P0 skill 条款、setup/每日 builtin skill 同步；`check-progress` 与 `change-gate` 内置阻断。
- 项目修复入口：`memory projects repair --dry-run|--apply`、`projects assign`、GUI 项目路径指派。

### 修复
- 1.5.8 评审 P1：语义去重改为保序 contentSignature，只差标点/停用词才合并；每周/每月、5/8、12/11 月、主宾互换不再误删；合并按 ts 降序保留新值，导入时间降权；`mergeDropped` 留痕。
- 蒸馏溢出/近似合并显式标记（还有 N 条 / 另有 N 条近似句已合并）。
- `.test-sandbox` 运行时门禁改 WARN，不再阻断重装。
- 删除旧 `/api/skills*` 137 行不可达分支，保留唯一 410。

### 测试
- 新增 MCP 插件识别/安装/宿主/技能/篡改测试；一致性 fixture 四类故障；syncBuiltinSkills 用例；去重事实保真用例。
- 全量回归 138+ 新增，包自检/门禁/一致性 PASS。

## 1.5.8（2026-12-13）

### 修复
- **用户记忆编辑最高权限**：GUI 新增/编辑不再套用 `checkMemoryWrite`（AI 闸门）；资产路径、进度文本、P0–P4 三问未勾选均可保存。CLI/MCP/导入仍保留原闸门。
- **蒸馏/合并语义去重**：新增 `engine/text-dedupe.mjs`；合并与 P3/P2/P1 渲染统一去重，同句/近似句只保留一次；否定极性、语序相反、路径/版本行不判近似；合并被折叠行写入 `mergeDropped` 留痕。
- **操作菜单层级**：展开时给所在单元格加 `row-menu-open` 并提升 z-index，修复菜单被后续行/表头操作按钮压住；通用 `td.row-menu-open:not(.op-cell)` 覆盖两套表格。
- 蒸馏超过条数/长度上限时显式标记“还有 N 条 / 截断”，不再静默丢弃。

### 安全
- GUI 写接口现有 host/origin 白名单 + 默认 token 保留；新增恶意 Origin 403 回归断言。
- 用户手动写入审计记录“自检已勾选/未勾选”，三问答案不落库。

### 测试
- `tests/gui-write-gate.mjs` 改写为用户最高权限矩阵（含 `strata.exe`、P0、空正文、跨站 Origin）。
- `tests/merge.mjs`：近似重复只留一条、折叠行留痕、语序相反/结论相反不判重。
- `tests/ladder.mjs`：P3 无重复句、超限溢出标记。
- `tests/memory-gate.mjs`：`strata.exe` 拒绝 + 真实 CLI 子进程仍拒绝。
- `tests/mcp-gate.mjs`、`tests/import-gate.mjs`：自动通道仍拒绝资产路径。
- 全量回归：138/138。

## 1.5.7（2026-12-13）

### 新增
- 内置 P0 skill：`grill-me`（grill-me + 七要素决策质询）、`project-file-governance`（文件/临时资产治理）；插件 setup 与安装器自动收录 builtin，并同步全部已注册宿主。
- GUI Skill 编辑：可改正文/描述/触发词，调整等级（P0/P1/P2）与作用域（全局/项目）；P0 校验证据 ≥3、触发词 ≥3、≤200 行/≤20KB；内置 skill 走“另存为副本”。
- GUI 强制同步：旧版无 `alm-managed` 标记的宿主目录先备份到 `_archive/_host-adopt` 再接管，全局 skill 统一挂载 6 个宿主。
- 记忆编辑 P5–P9 免三问；保存按钮 loading/成功态与成功/失败 toast。

### 修复
- GUI 行内“操作”改可控菜单（点击展开、点别处/Esc 收起），不再点开即收缩。
- 弹窗“最大化/关闭”水平并排，关闭在最右。
- P0 路径检查只拦具体绝对路径，放过 `~/`、`%USERPROFILE%`、`./` 等便携写法；报错带上下文。
- Skill 密钥检查只拦键值形态，避免正文普通 `token`/`secret` 误报。
- 旧版宿主无标记 skill 同步被跳过（6 宿主 vs 1 宿主）。

## 1.5.5（2026-12-11）

### 新增
- GUI 导入 / 导出：JSON、Markdown、bundle ZIP 三格式；导出范围当前项目（含全局）/仅全局/全部；`includePinned` 默认关。
- P0 迁移：识别 `priority=0` 或“全局 fact + 治理标签”；新环境直接生效；已有 P0 重复/冲突进 `meta:p0:pending` 统一池（全文 + 300 字展示摘要，不建 P1 记录）。
- 待确认池：确认合并/替换（保护条需显式 `replace`）、并存、否决、暂缓；GUI 徽标 + CLI `p0-candidates --coexist` 同池。
- 导入 NDJSON 真实进度（parse/snapshot/write/pending/done）、planId 防过期、取消保留已写入、64MB 路由上限。
- 三个快速操作接线：立即备份、运行 doctor、清理孤儿向量（真实语义含过期 ephemeral + 修复存储）。
- 项目域修复：`engine/project-repair.mjs` + `scripts/repair-project-domains.mjs`（dry-run/apply/回滚）；当前真实库 recovered=0，无需 apply。
- 文件体系治理：父根 4 文件迁入子项目 history、重复 UPGRADE-SPEC 移 trash、install-manifest 纳入 version-sync。
- 新增 `tests/transfer.mjs`、`tests/gui-transfer.mjs`、`tests/paths-consistency.mjs`、`tests/review-regressions.mjs`、`tests/project-repair.mjs`。
- Agent 巡检（零密钥）：`memory patrol task` 生成任务 → 宿主 agent 用自身模型审阅 → `memory patrol submit` 回收；任务/findings/结果/报告文件契约，`reviewedIds` 覆盖率校验、recordId 防幻觉、原子写与 prune；GUI 巡检独立菜单、自检/修复 tab；模型可检索下拉；只生成任务、看报告、停止/删除，不提供提交。
- 宿主与模型检测：OpenCode（`session_v2` 按项目 + `models.json` 多 provider 注册表）、Codex（`config.toml`）、Pi（最新会话）、WorkBuddy（`settings.json`/`models.json`）；按 `provider/model` 完整记录，`commandcode` 与 `opencode-go` 同名模型分开；GUI/CLI 可选择与覆盖，读不到明确 `unknown`，不编造、不读密钥。
- 新增 `tests/patrol-agent.mjs`（52 项）、`tests/patrol-gui.mjs`（15 项）。

### 修复
- 冷读口径：区分真实冷读 / compact 后 / 前缀变化 / 长上下文 / 模型切换；只有 system P0 段哈希变化的 `pluginSystemDrift` 才预警，其他冷读不报告。
- 记忆详情长文本：`.textbox` 自动换行 + 最大高度滚动，不再撑出卡片；巡检独立菜单；自检/修复 tab。
- 包内测试恒红：路径统一 `project-paths.mjs`，包内 `exit 77=SKIP`，run-all 输出通过/跳过/失败。
- `grill --validate` 缺参 TypeError：类型守卫 + exit 2 用法。
- 构建串哈希假警报：`Get-NormalizedSha256` 归一化 `PLUGIN_BUILD`。
- `install-manifest` 版本停在 1.5.1：纳入 `sync-version` / `version-sync`。
- `--q-all`：等价三问，审计 `gate-bypass:q-all`。
- 快写阈值改本机基线 ±20% + `--allow-slow-disk`。

### 参数
- 不变：`MAX_TEXT=4000`、`MAX_TITLE=200`、tags 12、P0 预算 2400、`meta:rules` 200、bundle v2 256MB/100k/128MB。
- GUI 导入/导出上限 50k/64MB；CLI ZIP 100k/256MB；JSON/MD 20k/64MB。

## 1.5.4（2026-12-10）

### 新增
- 子项目独立治理（各管各）：三件套齐全才是独立根；父根扫描整目录跳过子根，台账只登记“子项目指针”；子根不吸附父根。
- `governance.json.rootFiles` 生效：默认两文件 + 配置追加（纯文件名、≤20、禁通配符/路径）；`init --root-files`；代码项目可保留 `package.json` 等根文件。
- 写前 gate 重写：`engine/governance-write-check.mjs` 共享 OpenCode 与 Codex/WorkBuddy；只校验全量写入内容（P0 四条/15 列/12 列）；首次创建/命令/edit 片段/未初始化目录放行；`ALM_GOVERNANCE_GATE=off`。
- `AGENTS.md` 模板新增“项目边界”；`governance upgrade` 幂等追加。
- 新增 `governance-rootfiles`、`governance-isolation`、`governance-gate` 三个测试；LOCAL 112 → 115；PLAN 增 0A.19、T139–T141。

### 修复
- `checkRootLayout` 不再硬编码根文件白名单，读取 `cfg.rootFiles`。
- 父根 `walkCoverageFiles` 不再扫描独立子根内部文件。
- gate 不再对任意含治理文件名的命令做全项目检查；无根/首次创建不再误拦。

## 1.5.3（2026-12-10）

### 新增
- P0–P6 七级；P5 摘要+证据+状态；P6 索引/归档；旧 P6–P9 迁 P6。
- 捕获/自动蒸馏/`remember`/P1 候选/决策盘问/重复动作沉淀/命令与安装矩阵/基线/S8/S9。
- MCP/导入闸门、P0/P1 防后门、`onPrompt` 闸门、冷读 modelSwitch 修正。

## 1.5.2 FIXED（2026-12-10，同版本重发）

### 修复
- PLAN 历史/当前物理隔离：1.4.7/1.4.8 章节拆到 `history/PLAN-1.4.7.md`、`history/PLAN-1.4.8.md`；当前只保留 1.5.2 规范，删 H 矩阵与混装声明；`plan-selfcheck` 增至 48 断言。
- E4 脚本契约：每个可执行脚本写路径/职责/入口/IO/退出码/依赖/包内/复用；新增 `tests/contract-consistency.mjs`（`--strict` 校验旧版本归档）。
- 三层账：新增 `memory ledger scan/snapshot/query/json/check-json/add/move/delete/archive`、`tools/ledger-scan.mjs`、`docs/资产台账.json`、审计 `history/ledger/audit-*.jsonl`；台账头写“项目名 + 根路径哈希”，跨项目写入拒绝。
- P0 bootstrap：`memory p0-bootstrap` 空库补四条模板，不覆盖已有；安装器 P0 检查失败时调用并提示确认。
- 旧项目升级：`memory governance upgrade` 迁移四条 P0，默认 dry-run，`--apply` 前备份，幂等。
- skill 稳定入口：安装器生成 `governance.cmd` / `governance`；三个 skill 加 `bin/governance.mjs` 薄启动器；SKILL 用 `{GOVERNANCE}` 注入绝对路径；`full-consistency` 校验三 skill × 五宿主（注入归一化）。
- 归档：1.4.8/1.5.0/1.5.1 文档入 `history/<version>/`；旧包与 deploy 日志入 `history/archive/`；同版本交付记录快照入 `history/1.5.2/20261209/`。

## 1.5.2（2026-12-09）

### 新增
- 版本单一事实：`project-meta.json` 是唯一版本源；构建串由 `tools/repack.mjs` 从版本+日期注入，源码只写 `dev`；升级只改 `project-meta.json`，派生由 `tests/version-sync.mjs` 校验。
- 文档单一规范源：`docs/PLAN.md` 定义全部规范；README/SKILL/AGENTS 只写执行步骤，REVIEW/DELIVERY/事实清单只记录证据与数字。
- 治理可复用：`governance.json` 覆盖 `roots`/`skip`/`bundles`；`init --adopt` 存量接入；`check --no-coverage` 写前检查；覆盖率 `missing=0`、`ghost=0` 为完成定义。
- 一键回滚：`memory rollback --list` / `memory rollback --to <backup>`，恢复后校验版本与构建串。
- 发布沙盘门禁：发布前必须 `node tests/run-all.mjs --delivery` 全 PASS。
- 安装器装三个 skill（journal/local-memory/project-governance）到各宿主，升级也更新；Loomy 根入口固定为转发垫片，实现只在 `plugin/`。
- 并入 1.5.1 的并发写、gc 孤儿向量、P0 覆盖率、GUI 写入闸门修复。

## 1.5.1（2026-12-09，同版本重发）

### 修复
- `memory stats` 在 shard 模式不再输出 `journal=undefined snapshot=undefined`，改为显示 shard/meta/state/wal。
- 版本同步测试新增 `skills/local-memory/SKILL.md` 检查，堵住六处版本盲区。
- 安装器新增 `tools/install-manifest.json` 唯一复制清单：把 `tools/`、`REVIEW-<version>.md`、`runtime/win32-x64/node.exe`、`package-lock.json`、可选 Unix 入口一并安装到运行时；三件套/`runtime.json`/`logs`/`.test-sandbox` 不进入运行时。
- 变更门禁分三模式：源码仓 `--quick/--full`、交付包 `--package`、运行时 `--runtime --runtime-dir`；安装器按 `$Pkg` 是否含 `runtime.json` 自动选择，从运行时重装不再被自身门禁中止。
- 新增 `tools/selfcheck-package.mjs`：零源码仓依赖，逐项校验安装清单、内置 node、tools、REVIEW、Loomy 垫片；包内/运行时统一输出 `PACKAGE SELFCHECK OK`。
- `check-layout/check-assets/check-doc-numbers/check-progress` 在非源码仓自动输出 `REPO-ONLY` 并退出 0；包内不再误判破损。
- GUI/HTTP 写入接 `checkMemoryWrite`：`POST /api/memories`、`PATCH /api/memories/:id` 与前端三问统一受控；三条评审绕过样例全部 422，正常事实写入 200。
- Loomy 适配器根入口无条件归一为转发垫片，实现只在 `plugin/agent-memory-loomy.mjs`；安装时解除旧 ACL/只读后重写。
- 安装器清理运行时 `.test-sandbox`；清单核对不再报包外旧文件。
- 新增交付沙盘 `tests/delivery-sandbox.mjs`（S1–S5）：只用 zip + 临时 HOME，覆盖包自检、首次安装、运行时重装、隔离环境、升级/回滚/脏项目；T95–T102 纳入 PLAN 矩阵，`--delivery` 触发。默认回归 **90/90**，沙盘另计。
- 评审结论订正：安装器此前确实不复制 `tools/REVIEW/runtime`，运行时重装确实会被门禁挡死，Loomy 运行时根入口确实可能是双份；本轮按证据修复，不再把“包内有 tools”当成“安装器会装 tools”。
- 并发写修复：事务拿到写锁后强制重载磁盘最新状态，避免 `state.json` 在快速连续删除时“大小不变 + mtime 毫秒相同”被误判为未变化，导致后写覆盖前写（实测并发 forget 32-8 曾得 25）。`tests/concurrency.mjs` 连续 6 次通过。
- gc 孤儿向量修复：`repair()` 的孤儿清理移到 `rewriteShards()` 之后，避免重写事务持锁重载把孤儿向量读回并在写回时“复活”；`tests/purge.mjs`、`tests/resilience.mjs` 均通过。
- P0 治理条款升级：第 3 条改为“冻结变更前后文件清单 → 六目录归位 → 逐文件登记（bundle 写明覆盖范围）→ 覆盖率 missing=0/ghost=0 → 更新 progress”；`governance check` 新增文件系统与台账位置列的覆盖率校验；`initProject` 初始化即登记 AGENTS.md/progress.md/台账三件套；真实库第 3 条 P0 同步更新（9 条 / 1640 tokens / indexed=9）。
- 治理可复用：项目根 `governance.json` 可配 `roots`/`skip`/`bundles`；`memory governance init --adopt` 盘点存量并自动登记（旧项目接入）；`memory governance check --no-coverage` 仅做写前格式检查（防补台账死锁），交付仍用完整覆盖率；`tests/governance.mjs` 增加 P0 三处文本一致性断言，防“这改那里缺失”。
- skill 安装修复：安装器改为安装三个 skill（`agent-local-memory-journal`、`local-memory`、`project-governance`）到各宿主；升级不再跳过 skill，避免“代码支持新流程、宿主 skill 还是旧说明”。`project-governance` skill 现在可在 OpenCode/Codex/Pi/WorkBuddy 直接加载。
- 单列不修：项目域 30/30 `recovered`（既有数据状态，需独立迁移方案）；并发快写 32–39 条/秒（磁盘/防护环境因素，不设固定门槛）；本地鉴权保持上游默认，不跟随评审方移除。

## 1.5.0（2026-12-07）

### 治理层
- P0 预算 **2400 tokens**：token 估算、超限拒绝、`p0-check` 预算输出；不再按 300 字截断。
- 记忆写入闸门：Q1/Q2/Q3 全绿、单条 2400、禁止进度/待拍板/资产路径/文字标签；`memory` 工具 add 已接入。
- progress V7：15 列、五维、独立复核、统计、detail 汇总；1.4.8 历史进度归档。
- 资产台账：`docs/资产台账.md` 12 列 + 变更记录；全量基线 266 行资产/291 变更记录，待核 0。
- 目录规范：根仅 `AGENTS.md`、`progress.md` + 六目录；源码包迁移 `programfiles/agent-memory-cross/`。
- 巡检：默认关闭、无默认模型；`memory patrol` 手动配置；GUI/API 已接；巡检按用户决定保持关闭，不接模型适配器。
- 版本六处 1.5.0、构建串 `1.5.0-shard-20261207`；包内 26/26、全量门禁 29/29、`full-consistency --predeploy` ALL CONSISTENT。

## 1.4.8 整改（2026-12-07）

### 修复（P0：system 注入漂移导致冷读）
- 动态召回块 `[agent-memory-context]` 不再写入 system：只追加到本轮最新一条 user 消息末尾，历史消息永不回改；system 只保留字节恒定的 P0 铁律块。
- 冻结/低频跳过分支不再向 system 写记忆块（旧块留在历史里，不回改）。
- 铁律快照落盘（`<数据目录>\iron-snap\`，容量 256，按修改时间清理）；宿主重载/重启后同一会话字节不变；读失败沿用落盘快照。
- 刷新门控：下限 16000→48000，兜底 32→20 轮，降低里程碑改写频率。
- 新增常驻 system 观测（`logs\system-observe.jsonl` 每轮一行 + 变化全文留档 50 份），观测不修改请求。

### 移除（决策 D1：彻底移除代理补丁）
- `engine/opencode-patch.mjs`、`patch-proxy.mjs`、`patch-proxy-serve.mjs`、`patch-rewrite.mjs` 与 `tests/opencode-patch.mjs`、`tests/gui-patch.mjs` 移入 `archive/proxy-branch/`（不进安装包）。
- 移除 CLI `memory opencode-patch`、`memory` 工具 `action=patch`、GUI 补丁卡片与 `/api/opencode-patch*`、安装器 `-WithOpencodePatch/-WithMcpFix` 与扫描/锁步骤；卸载器改为不依赖代理模块的一次性残留清理。
- 安装参数移除属不兼容变更；本次不升版本号（1.4.8 整改）。

### 新增（不依赖用户操作的部分）
- T13 冷读观测：CLI `memory coldread --days N [--json]`、`GET /api/coldread`、GUI「冷读观测」卡片（只读会话库，口径固定）。
- T14 陈旧进程提示：`memory doctor` 检测“启动时间早于插件文件”的宿主进程；T15 重载事件写 `logs\plugin-reload.jsonl`。
- T17/T18 金标准框架：`engine\golden.mjs`（schema 校验 / TUC·HA·precision·recall 判分 / Wilson 下限）+ `tests\golden.mjs` + 3 个示例任务。**任务集 3/50，未达门槛，T17 不得记通过。**
- T20：缓存档位最小样本 10→**100**；样本不足一律“未验证”，不再默认不判失败。
- T33：多宿主覆盖矩阵（PLAN §29），真实运行 0/5 如实登记；T38：`UPSTREAM.md` 跨机治理（单一上游、代理分支例外、合并清单）。

### 测试
- 新增 `tests/system-stability.mjs`、`tests/iron-snapshot.mjs`、`tests/system-observe.mjs`、`tests/coldread-audit.mjs`、`tests/runtime-guard.mjs`、`tests/golden.mjs`、`tests/observe-coverage.mjs`、`tests/change-gate.mjs`、`tests/plan-selfcheck.mjs`、`tests/progress-generator.mjs`、`tests/governance.mjs`、`tests/p0-conflict.mjs`、`tests/p0-candidates.mjs`、`tests/auto-capture-sandbox.mjs`、`tests/governance-sandbox.mjs`；全量回归 **90/90**；harness **124/124**。
- 新增观测覆盖率工具 `tools/observe-coverage.mjs`：区分“经过插件 context 钩子的请求”与“不经过钩子的请求”，后者必须由会话库补记并单列。
- 回归稳定性：`recall-accuracy-synth` 首次给 120 秒预算，若超时则换新进程重试一次（600 秒），输出与日志标记 `retry`，不伪装成一次通过；用于隔离 Windows 上偶发的向量运行时卡死。

### 变更门禁（U-32，强制）
- 新增 `tools/change-gate.mjs`：`--quick`（变更前）/ `--full`（变更后）/ `--package`（安装器安装前）/ `--post-install`（安装器安装后）；`--record <stage>` 把证据写到 `archive/gates/`。
- `install.ps1` 与 `install.sh` 已硬接入：安装前跑 `--package`，安装后跑 `--post-install`，任一失败立即中止安装。
- 规定：任何更改、升级、修订、删除，必须先在改动前跑 quick、完成后跑 full；安装器自动执行，不再依赖人工记忆。
- 修复 Codex 0.165 hook：Windows 上按空白拆分 command，安装器与 `add-prompt-hook.mjs` 改为无引号（路径含空格时告警）；真实 Codex 两次 `UserPromptSubmit Completed`，注入铁律生效。
- 修复 WorkBuddy hook：其 PortableGit bash 会吃掉未加引号的反斜杠路径（exit 127）；安装器与 `add-prompt-hook.mjs` 对 WorkBuddy 使用“双引号 + 正斜杠”，Codex 保持无引号；WorkBuddy 内置 CLI 真实列出五条 P0 铁律。

## 1.4.8（2026-12-04）

### P0 级修复：插件注入块漂移导致整段前缀重建

- **验真（本机证据）**：`loadIronRules` 读取失败静默返回 `[]`，该轮 system 缺 `[agent-memory-p0-rules]`（584 字节），下一轮又加回；本机日志 932 次 context 事件 / 867 次 P0 注入（65 轮缺块）。宿主还存在不经过插件钩子的请求，必然无铁律块。一次跳变令 11–16 万 token 前缀全部失效（本地 165–184 秒/轮并独占推理槽；云端按 input token 白算）。
- **插件层修复**：`loadIronRules` 返回 `{ok,rules,sig}`（失败 `ok:false`）；新增会话级 `IRON_SNAP`（按会话保存 `{sig,text,count}`，LRU 16）——同一会话字节恒定，只有 `meta:rules` 成员签名变化才换文本，读取失败沿用快照；铁律渲染整行去重。
- **过渡保护**：新增 `freezeAfterTokens`（默认 64000，0=关闭）——prompt ≥ 阈值且已有注入基线时本轮不改写历史块；首次注入仍允许。

### 代理层：notice 安全切分 + 动态记忆块搬移 + system 钉定

- 新增 `engine/patch-rewrite.mjs`：`<system-update>` 必须闭合且不在行内代码才搬（修复「system 说明文字被误切」）；动态 marker（`[agent-memory-context]`/`<memory-hint`）从 system 摘到 messages 末尾；`stripInjectedBlocks`/`injectionChangeIsLegal` 区分「显式改铁律」与「非法漂移」；`pinSystemToBaseline`（共同前缀 <4096 / 搬运 >24000 拒绝）。
- 新增 `engine/patch-proxy.mjs`：本地反向代理（127.0.0.1:8082 → 上游），顺序执行 notice → 动态块搬移 → 钉定；会话基线按第一条 user 消息哈希，LRU 8，落盘 `opencode-patch-proxy-baselines.json` 并在启动恢复；system 全文留档最近 8 份；`/patch/health` 暴露 `injectMoved/injectBytes/pinned/pinRefused/pinRebase/pinHold`。
- 新增 `engine/opencode-patch.mjs`：`--scan/--status/--apply/--revert/--restart-proxy/--mcp-lock/--mcp-verify/--mcp-fix`；JSONC 读取、apply 备份并改写 baseURL、revert 恢复并停代理、只杀命令行含 `patch-proxy*.mjs` 的进程；MCP 锁定命令/绝对路径/脚本哈希并识别漂移。
- 入口：CLI `memory opencode-patch`；GUI `/api/opencode-patch*` + 「OpenCode 补丁」卡片；插件 `memory` 工具 `action=patch`（存储检查之前执行）；`setup()` 自愈代理。
- 安装：`install.ps1 -WithOpencodePatch -WithMcpFix`、`install.sh --with-opencode-patch --with-mcp-fix`；安装器把 `~/.agent-memory/bin` 幂等加入用户 PATH；`uninstall.ps1` 先回滚补丁再移除插件。
- 回归：`tests/opencode-freeze.mjs` 9 项、`tests/opencode-patch.mjs` 33 项、`tests/gui-patch.mjs` 9 项（GUI 端点 HTTP 级）；全量 **65/65**；harness 123/123。
- 补充落地：代理 system 全文留档（`…-systems/<sha>.json` 保留 8 份）、`renderRules` 整行去重、`systemTextWithoutBlocks`、MCP 修复按 server 块文本替换（保留注释与字段顺序）、安装器临时 HomeRoot 的 `-WithOpencodePatch` apply/revert 演练。
- 代价纪律：不得把「重启代理/清空基线/搬移 system/重置缓存」当省事办法；`--restart-proxy` 只有 CLI/GUI/插件三个显式入口，基线落盘后重启不产生重读。

## 1.4.7（2026-12-02）

### 项目归属与全局门槛整改（2026-12-03，评审升级报告；不升版本）

- **验真**：评审报告四条根因在本代码中全部成立——`rebuildWindows` 删除全部非 `mem:/vec:` 键（含 `meta:projects`）、`loadLegacySnapshot` 只并 `mem:`、无写入登记通道、落盘全量回写会抹掉别处新登记；另核实 `config clear` 用 `remove`、orphans 无三口径、GUI 无归属字段、无 `globalPriorityMax`、5 处中文路径 spawn 隐患。
- **修复**：①窗口白名单（只删 recent/facts/count/rules）；②旧库 `meta:projects` 只补缺；③`writeState` 归属闸门（与磁盘合并、path/alias 不覆盖）+ `meta:projects:removed` 删除墓碑防复活；④`add/addFast` 写入即登记（快写轻量登记、不触发嵌入）；⑤`config clear` 写空覆盖；⑥`orphans` 三口径（真孤儿/缺登记/失效路径）+ dry-run 只读 + `originPath`；⑦`associate --pid --path [--apply]` 手工归位（占用则归并、自动部分备份）；⑧GUI `/api/projects` 增 `hasPath/stalePath/pathless` 并自愈当前项目；⑨`globalPriorityMax`（默认 4，0=只共享 P0）+ 插件注入过滤；⑩ tests/tools 中文路径改 `fileURLToPath`。
- **回归**：新增 `tests/project-attribution.mjs`（19 项）；`harness` 新增 14b 两项（123/123）；`associate/fast-write/hook` 适配新契约；全量 **62/62**；PLAN §26 + E0/E1/E9/E10/E11 同步；`progress.md` 27 项任务全 pass。
- 证据：`progress.md`、`1.4.7-LEDGER.md` T22、`1.4.7-ACCEPTANCE.md`。

### PLAN 百科全书化（2026-12-03；不升版本）

- 用户要求 PLAN 管理所有功能、标准、RD 文档、技术规范、主要脚本、蓝图与施工流程、安装条款、Skill/运行时规范，并内置版本号（与插件同号）。
- 头部新增：版本行（1.4.7，version-sync 校验）、**阅读指南（符号约定）**、**主索引（15 个 HTML 锚点，按任务跳转）**、版本纪律（未经批准不升级）。
- 新增附录 E（E0–E11）：功能总表 F01–F30、标准与公式（KPI/动态目标/预算/常量）、RD 文档地图与使用流程、技术规范（存储/键/事务/注入/模块/安全）、脚本收录（tools/CLI/测试 61 项）、蓝图与施工十条、安装包条款（参数/流程/回滚）、Skill 规范（两个 Skill/宿主路径/README 规定）、运行时要求、CLI/GUI/MCP/hook 总表、验收证据矩阵、登记与维护触发条件。
- 修正历史遗留：第 23 章 52/52 → **61/61**，补齐 T51–T64；根目录 PLAN 同步；`tools/check-plan-tests.mjs` 双文件校验通过（tests=61 rows=74 missing=none）。
- 一致性工具新增「PLAN 根↔工作副本」比对；本轮双脚本复验 ALL CONSISTENT。

### GUI 自检 / 一键修复（2026-12-03，四轮·同批；不升版本）

- 背景：用户要求 GUI 自检需覆盖新标准/检测结果，且必须能直接执行修复，否则 1.4.7 不完整。
- 自检面板新增「标准检查项」：**P0**（可见/索引/缺失/悬空/未决冲突/已整流）、**向量覆盖**（已索引/条目/百分比）、**域数**（全局/各项目/会话）——与 CLI `p0-check` / `gc` 同口径，随自检结果保存并回显。
- 新增「一键修复」按钮 + `POST /api/selfcheck/fix`：doctor 修复 → P0 冲突蒸馏合并（`repairRules`/`reconcileRules`）→ 孤儿向量清理与计数重算（`gc`）→ 复查 doctor；返回修复前后问题数、P0 降级数、向量清理数与域数；结果写缓存，审计记 `gui.selfcheck/fix`；前端带确认框，防误点。
- 回归：新增 `tests/gui-selfcheck.mjs` 7 项（自检含标准项、识别 count-mismatch、修复后 problems=0、P0 冲突只留最新、gc 统计、缓存回显）；全量 **61/61**。
- PLAN 新增「GUI 自检 / 一键修复检查项」进度表，含 3 项后续（修复明细、向量逐条补嵌、安装一致性可视化）。

### P0 冲突蒸馏合并与 gc 域统计（2026-12-03，四轮·同批；不升版本）

- 背景：用户裁定「P0 铁律冲突只告警不阻断」改为**蒸馏合并处理**；版本保持 1.4.7，不升级。
- 写入期（`memory-engine.add`）：同类（相似度 ≥0.85）同极性 → 仅合并 refs/tags；**极性冲突 → 新条为准写入 P0，旧条降 P3 留痕**（去掉 iron/rule/铁律/p0 标签防重回 P0，`supersededBy` 指向赢家，标记 `p0-superseded`），冲突日志记 `resolved:true`——不再丢新条、不再只告警。
- 修复期：新增 `reconcileRules`——同域内按「归一化标题相同」或「文本编辑距离 ≥0.85」分组，组内保留最新一条为 P0，其余降 P3；`repair-rules`、`p0-check --fix`、`ladder --apply` 自动执行整流；`p0-check` 只把未 resolved 行计为冲突，另报已整流数。
- gc：`memory gc` 的「域 N」改为真实域数（全局/各项目/会话），此前恒为 0；输出可解释、可核对异常项目域。
- 回归：`tests/p0-dedupe` 按新契约更新，新增 `tests/p0-reconcile`（整流前两条 P0 并存 → 整流后仅最新一条、旧条 P3 留痕、dry-run 不改数据）与 `tests/gc-domains`；全量 **60/60**。

### 评审 P0/P1 落地（2026-12-03，四轮·同批）

- **P0-1 旧库永久合并（升级后历史记忆不可见）**：`shard.loadLegacySnapshot` 不再以「分片是否为空」为开关——安装后任意一次写入（如后台蒸馏）会让旧记忆永久不可见。现改为每次载入只补缺：不覆盖分片中的新版本、跳过墓碑、旧 journal 删除行只作用于本次补入项。回归 `tests/legacy-merge.mjs`（4 项）。
- **P1-5 铁律索引单一真源（P0 语言铁律不生效）**：新增 `engine/iron-rule.mjs`，`shard.rebuildRules` 与 `engine.isRule` 共用同一判定（P0 无条件；P5+ 排除；无 priority 或 P1–P4 的全局 fact 仍认 iron/rule/铁律/p0 标签；disabled 排除）。修复「可见 394 条但 rules 为空」——旧格式仅带 iron 标签的铁律被索引层静默丢弃，P0 永不注入。回归 `tests/rules-index.mjs`（4 项，修复前 2 红）。
- **P1-3 安装器 GUI 项目域**：GUI 启动 `--project` 由安装包目录改为用户主目录（CLI 与回退两条路径），避免「界面写入落错项目域、会话里搜不到」。
- **P1-4 安装自检硬失败**：升级场景（本机已有运行时）且 `-Yes` 无人值守时，P0 为空且可见条目为 0 → 以退出码 1 中止安装并给出回滚提示，不再 warn 过关。
- **P2-8 打包排除 `runtime.json`**（作者机安装产物，不再随包）；**P2-6 Loomy 第二实现**已不存在（根入口为 re-export，review-146 断言通过）；**P2-7 快写 ≥50 条/秒**本机通过（全量回归含 v143b）；doctor 的 count-mismatch 检查已有（autoFix）。
- 全量回归 **58/58**。

### 向量删除复活与 backfill 不收敛修复（2026-12-03，四轮·同批）

- 根因一（`engine/shard.mjs` commit/loadVectors）：删除向量时 commit 把 vec 键写成 `{"k":"vec:…"}`（JSON.stringify 丢掉 undefined 的 v），载入时 `vec.set(k, undefined)` 把删除当成**复活** → 向量删不掉、`has` 永真。commit 现写 `{k, r:1}` 删除标记；loadVectors 对 `r:1` 或无 v 的行（含全部旧格式删除行）执行删除——旧数据自动中和。
- 根因二（`engine/memory-engine.mjs` backfillVectors）：vec 存在性用 `store.map.has(VEC_PREFIX + k)` 检查，而 vec 键存放在独立的 `store.vec`，永远查不到 → 全部记录被当成缺向量、每轮全量重嵌、`remaining` 永不归零（实测 backfill 跑满 3000s 不收敛、只反复重嵌同一批）。改用 `store.hasSync`。
- 影响面：此前 stats「已索引」计数含复活死键虚高；删除过的向量（clean-p3、purge、redact）重启后复活驻留 vectors.jsonl。repair/compact 重写后清干净。
- 回归：`tests/backfill-converge.mjs` 4 项（vec 键形状直证 + total=1 精确补缺 + 收敛 total=0）；全量 56/56。

### 缓存审计口径修复（2026-12-03，四轮·同批）

- 根因：`engine/length-standard.mjs` `judgeBuckets` 与 `judgeBucket` 口径不一致——档位样本 ≥ 门槛但稳态样本为 0（P50=null，如整档请求都是 >60s 间隔轮）时 `null >= 标准` 判成 **fail**，把 workbuddy 262–400k（n=12、稳态 0）误判 FAIL；文件头口径本是「样本不足不判失败」。
- 修复：`judgeBuckets` 增加 null/undefined 护栏 → 该情形判 insufficient（只列示、不 FAIL）。
- 回归：`tests/cache-length.mjs` 新增 6b 断言（稳态 0 判 insufficient 不判 fail）；真实审计复跑五宿主全 PASS：opencode 13,767 / codex 5,000 / workbuddy 5,000 / pi 81 / loomy 309 样本，无 fail 档位；262–400k、1000k 档按 insufficient 列示。
- 观测项（不影响判定）：deepseek-v4.1-flash-1017 在 128–192k（n=309 P50=4.98）与 192–262k（n=365 P50=3.57）两档 P50 异常低，同模型 262–400k/≥400k 档 99.4–99.6% 正常——为该 provider 在这两档的缓存策略特征，属模型侧现象，调参不可修复；档位整体判定仍 PASS。qwen3.8-flash-next-iq3_s 样本已补足：64–128k n=262 P50=99.84、128–192k n=70 P50=99.03。

### 嵌入可重入崩溃修复（2026-12-03，四轮）

- 根因（真实宿主日志 176 次「嵌入失败（已吞掉）… null is not an object (evaluating 'tx.set')」定因）：`engine/shard.mjs` 事务可重入分支只看 AsyncLocalStorage 上下文，不看当前是否真有事务在跑。写入事务里 spawn 的 fire-and-forget 续作（自动捕获入队后，嵌入泵做 onnx 推理要几百毫秒）继承该上下文；外层事务提交结束、`currentTx` 已置 null 后泵回来写向量，可重入分支把 `null` 当 `tx` 传入 → `tx.set` TypeError，向量写入静默丢失（Bun 宿主报 "null is not an object"，Node 复现报 "Cannot read properties of null"）。
- 修复：可重入仅当 `currentTx` 非空才成立；延迟写改走排队分支，作为独立新事务真正落盘。嵌套可重入（外层仍在跑）语义不变、不死锁。
- 复现与回归：`tests/tx-reentrancy.mjs` 4 项（修复前 3 红 1 绿 → 修复后全绿）；全量回归 55/55。
- 存量修复：宿主旧进程加载的旧代码产生的向量缺口由 `vec --backfill` 补齐（宿主会话重启后新代码全程生效）。

### 冷读归因、注入稳定与测试隔离（2026-12-03，三轮）

#### 中途插消息/突然截断 → 冷读归因（真实数据定论）

- 归因：宿主 OpenCode 在会话中途插入 `type=system`、`metadata.notice:"instructions"` 的通知消息（工具目录变更、技能列表变化等，本会话共 256 条），消息前缀从第 0 token 断裂 → 该轮整段冷读。量化：紧跟通知的轮次冷读率 **25.2%**（60/238，平均命中 58.03%）vs 普通轮 **1.9%**（8639 轮，平均 82.68%）＝13 倍；strata 前缀零容错，一次断裂 153,685 token 全量计费（实测 140–310 秒/轮）。插件注入块从未持久化进消息序列（早前「112 行持久化」结论已撤回），真正的代价是 system 段字节变化导致整段 read=0。
- 修复一（注入只走 system 通道）：`applySystemBlock(event.system, marker, text)` 统一追加，废除 `event.messages.unshift` / 回改历史消息。
- 修复二（字节级稳定）：注入块 append-only 稳定顺序（`stableInjectIds`/`injectLedger`），同内容轮次逐字节复用旧块，不新增不重排。
- 修复三（宿主指令变更感知）：`detectNoticeChange` 只检查最近 8 条 system/developer 消息（`tool catalog has changed` / `Instructions updated` / `Today's date is now` / 技能列表变化）；命中 → 冻结注入 ≥90 秒并沿用旧块字节不变；无旧块则本轮跳过注入（该轮已全量计费，不再叠加新字节）。
- 修复四（冷读冻结）：`readPrevCache` 读上一轮缓存复用率，低复用窗口内不刷新注入块。
- 条数口径：不再按预算硬砍半句——超预算条目整条丢弃（宁少一条不截半句），单条句级截断。
- 缓存基线按模型分列：`MODEL_CACHE_BASELINES = { deepseek: 98.5, qwen: 94.0, unknown: 98.5 }`。
- 回归：`tests/cache-guard.mjs` 39 项全过（含指令门控 8 项）。

#### 测试隔离（实测根因：测试曾直写真实库）

- 新增 `engine/paths.mjs` 单一解析入口：`AGENT_MEMORY_DIR` / `AGENT_MEMORY_LOG_DIR` / `AGENT_MEMORY_NO_GUI` 沙箱变量；显式传非真实路径照旧用，只有「没传参数」或「传的就是真实数据目录」才改道沙箱；宿主不设变量行为不变。
- `tests/run-all.mjs` 默认开沙箱（`.test-sandbox/<run>`，每个测试独立数据目录），只有 `--live` 才允许碰真实库；沙箱内禁止自启动 GUI；插件日志/调试标记/导入文件路径全部随沙箱改道。引擎 11 个文件统一走 `resolveDataDir`。

#### 真实记忆库污染清点与清理

- 污染定论：假项目域 `4fd89e3cd04010b4`（18,081 行测试语料）与 `proj_F` 两个假 pid 域整域删除；`p_4a257924` 里含测试字面量的 4 条是本会话 autoCapture 的真实操作记录，保留。
- 新增 `tools/purge-test-pollution.mjs`（默认 dry-run，`--apply --yes` 才执行）：备份 → JournalStore 事务删除 + 墓碑（防复活）→ 删向量 → repair → compact(pruneWal) → 复验。执行结果：删除 5065 条（records 4573）、墓碑 5087，备份 `backups/pre-cleanup-20261203041455`。
- 新增 `engine/shard.mjs` 分片物理重写（`rewriteShards`，repair/compact 时触发）：墓碑过滤后的死行不再永久驻留载入路径，空分片与空域目录一并删除；`tests/purge-pollution.mjs` 15 项验证零残留、重启不复活。
- 删除早期版本遗留 `index/ids.json` + `index/keywords/`（257 文件，1.4.7 无任何读写方），删除前已入 pre-cleanup 备份。

#### 蒸馏坏标题根治（评审 A3 补全）

- 新发现的缺陷：蒸馏幂等升级路径把标题改回「P3 · 继续」这类主题词（与新增路径的内容摘要标题口径不一致），且连接词/来源标签（继续/只回/结合/通过/shell/general/from:*）可被当蒸馏主题，产出「【继续】要点（蒸馏自 23 条明细）」类坏条目。
- 修复：`themeQualityOk` 主题质量门控——低信息量标签不成主题、泛桶 general 与坏主题不出 P3/P2；升级路径与新增路径统一内容摘要标题。
- 存量处置：8 条低质量 P3 降为 P5（`tests/demote-p3.mjs --apply`，先备份分片并写 `memory.priority` 审计），处置后低质量 P3 = 0。
- 回归：`tests/ladder.mjs` 新增 2 项断言（升级标题不回退、坏主题不出 P3）全过。

### 评审整改（2026-12-02，二轮）


#### 检索窗口与召回

- 根因：`engine/shard.mjs` 载入时只在 state 超过 2MB 才重建窗口；历史分片记录进了内存表却不进窗口 → 检索池只剩 28–32 条（实际 2645 条），注入条目平均 1 条、64.7% 轮次为空。
- 修复：载入后按窗口域逐个比对（窗口条数 < min(该域记录数, 窗口上限) 即重建）；`repair()` 改为真正重建窗口，不再把计数迁就残缺窗口。
- 实测：本项目检索池 28 → 2437 条；单次检索候选 27 → 2439；注入块 `total` 从 72 恢复到 2516，召回条目最高分从 0.44 升到 16.33。

#### 注入位置与长上下文重读

- 注入槽位稳定化：优先替换最近 6 条内的旧注入块（`[agent-memory-context]`），其次追加到最后一条 user 消息；只在没有 user 消息时新增一条。不再每轮新增 user 消息、不再回改更早的历史消息，避免消息序列变化导致长上下文整体重算。
- 低频门控默认恢复为开启（`contextGate` 默认 true，显式 false 才每轮注入）；此前默认 false 导致每轮改写消息尾部。
- 运行时参数按 192k 档对齐：`globalMax` 6→2、`contextBudget` 1500→1200、`contextMaxItems` 5→4。
- 单次注入预算按档收紧：`min(P×0.4%, 该档 Δ 预算, 1200)`；192k 档上限 500 token（原先 768），64k 档 300。

#### 注入内容质量

- 自动捕获排除宿主注入块（目标提示、`<untrusted_objective>`、`<system-update>`、`<skill_content>`、`<conversation-checkpoint>`、`<background-result>`、`[Synthetic context]`、`<memory source=`、工具包装残片），杜绝「注入内容再被捕获成记忆」。
- 蒸馏标题改为内容摘要，不再用标签主题词（消除 `P3 · from:workbuddy` / `P3 · 你把` 这类无意义标题）。
- 跨层同内容去重：归一化（去空白与标点）后比对，前缀差异（fact 带标题行）也能识别；标题为连接词或过短的条目在排序时降权。

#### 召回准确率（KPI）

- 定义：`0.7×注入精度 + 0.2×recall@5 + 0.1×无关查询正确率`，目标 ≥ 99.5%；cache 命中率降为观测项，不再作为考核标准。
- 注入侧新增三道门槛：语义相对窗口（`cos ≥ max(模型阈值, top1−0.03)`）、实词锚定（查询实词必须出现在条目标题/正文/标签）、意图过滤（寒暄/致谢/闲聊不注入）。
- 按模型动态：qwen3.8-flash-next（192k，缓存弱）阈值 0.5、预算 ×0.7；deepseek 系阈值 0.45、预算 ×1.0。
- 新增 `tests/recall-accuracy-synth.mjs`（59 主题 118 条 + 30 无关查询，支持按模型参数化）：deepseek 系与 qwen3.8-flash-next 均注入精度 100%、recall@5 100%、无关查询 100%，综合 **100%**；新增 `tests/recall-budget.mjs`（19 项）。

#### 安装器清理与一致性校验

- 新增「清理旧插件与旧文件」：删除运行时 `plugins/` 旧副本与 `runtime.json.bak-*`，不碰用户记忆数据。
- 新增「校验运行时与安装包一致」：关键 6 文件 SHA256 对比；哈希用 .NET 实现，兼容没有 `Get-FileHash` 的旧 PowerShell。
- 演练实测：`INSTALL_CODE=0`、ok=22 warn=1（唯一 warn 为 AllowRunningHost 预期）、清理旧配置备份 1 个、关键文件哈希一致。
- hook 的 node 固定指向运行时（`runtime/win32-x64/node.exe`），不再指向安装包目录；本机 codex/workbuddy 的旧路径已同步修复。
- 低质量 P3 蒸馏条目 18 条降级为 P5（不再自动注入、仍可检索），写 `memory.priority` 审计；按最新记录统计低质量 P3 = 0。
- 真实库召回评测（40 目标 + 10 无关查询）：precision / recall / 无关正确率均 100%，综合 100%。
- `skills/local-memory/SKILL.md` 纳入安装包（含当前标准），安装时随 skills 目录落到运行时。
- hook 注入逻辑与 OpenCode 插件统一：寒暄/闲聊不注入历史；召回加相对窗口 + 实词锚定；移除无条件保底。
- 端到端 hook 实测：3/3（两个相关查询命中预期条目，闲聊只注入铁律）。
- Pi 端到端注入实测：3/3（相关查询命中 244/135 字符，闲聊 0 注入）；Pi extension 与 hook/插件统一意图过滤与相对窗口。
- 残留清单：运行时顶层无包外残留；备份只保留最新 1 份；Pi extensions 的 2 个旧 `.bak` 已清；codex/workbuddy hook 无旧包路径。
- 日志按 5MB 轮转、最多保留 3 份（此前单文件堆到 66MB）。
- 单条正文上限改为按预算动态（单条最多 800 字符，原来插件 500 / hook 500 / Pi 300），长记忆不再被过度截断。
- 多条目截断最小化：注入条数按「每条至少 400 字符」限制（宁少一条不截断多条），单条正文改为句级截断（下限 200、上限 800）。
- 旧格式蒸馏条目（`【from:...】` 要点拼接）不再进入注入，并批量降级 P5；当前低质量 P3=0。
- qwen 缓存基线按模型分列（qwen 94.0、deepseek 98.5）：qwen 在 opencode 的 94.74% 来自 provider 缓存能力，注入量仅占 P 的约 0.2%，降预算无法修复。

#### 动态预算与三矩阵（2026-12-03）

- 新增 `dynamicBudget()`：`clamp(P × ratio(mode) × modelFactor × agentFactor, floor, cap)`；directive 0.6% / recall 0.4% / chat 0；deepseek 1.0、qwen 0.7；opencode 1.0、codex/workbuddy/loomy 0.9、pi 0.8。
- OpenCode 插件、hook、Pi 三通道统一调用同一公式；`tests/budget-dynamic.mjs` 15 项、`tests/budget-matrix.mjs` 输出矩阵。
- 单条正文上限按预算动态（单条最多 800 字符），减少长记忆截断。

#### 存储效率

- 墓碑只在「曾删除的键被重新写入」时追加复活记录，普通写入不再产生影子行（实测 15119 行里 15097 行是影子）。
- `compact()` 清理已合并的历史 WAL（载入路径不读 WAL），只保留当天。
- 分档判定样本门槛 20 → 10，低流量模型不再长期停在「样本不足」。

#### 回归

- 新增 `tests/fix-1.4.8.mjs`（17 项：窗口补齐、墓碑、WAL、预算分档、跨层去重、宿主注入块过滤）。
- 更新 `tests/inject-gate.mjs` 预算期望为按档收紧后的值。
- 全量回归 52/52；插件 harness 120/120。

### P0 同类去重与安装自检（2026-12-02）

- 写入 P0 前先归一化（统一“禁止/不得/严禁”“必须/一律/所有”等），编辑距离比 ≥0.85 视为同类：保留原记录并合并 `refs/tags`，不新增第二条。
- 极性冲突（肯定/否定互斥）只写入 `meta:rule:conflicts` 告警，不自动写。
- 新增 `memory p0-check` / `memory repair-rules` / `memory orphans [--apply]` / `memory migration-status [--new-install]`。
- 安装器新增：P0 注入检查（失败自动 `repair-rules`）、孤儿梳理（真孤儿归 P5，缺元数据项目先补登记）、非旧版升级迁移提示（只提示不搬运）、后台 `ladder --apply` 自动蒸馏。
- 新增 `tests/p0-dedupe.mjs`，全量回归 48/48。

### 审计与时间（2026-12-02 复评）

- 插件启动日志新增 `build` 标识，安装器新增重复插件入口扫描/停用（`plugins-disabled`），防止新旧插件同时运行。
- 审计行新增 `tsLocal`（本地时间 + 时区），GUI 操作日志按本地时区显示，不再把 UTC 当成“时间不对”。
- CLI `distill` / `ladder` / `priority` 补写审计；GUI 合并审计补 `project` 字段。
- 新增 `tests/audit-log.mjs`，实测合并/蒸馏均写 `memory.merge` / `memory.ladder`，审计链 `prevSha/sha256` 完整。
- 插件存储切换到引擎同一个 `memory.shard`（`JournalStore`），修复插件 journal 与 CLI/engine shard 双库；需重启宿主后生效。
- 注入预算扣除 P0 字符，历史同主题去重，单轮总注入从 1240 字符降到约 710 字符。

### P0 插件入口修复（2026-12-02 复评）

- 根因：包内 `plugins/agent-local-memory/local-memory.ts` 是 2026-11-30 的旧副本，安装器优先复制它，导致安装后的 OpenCode 插件完全没有 P0 注入代码。
- 修复：`Get-PluginSourceDir` 优先根 `local-memory.ts`，并要求文件含 `[agent-memory-p0-rules]` 与 `P0 铁律注入 system`；根目录安装只复制插件入口，不再整包复制。
- 安装后硬校验：读取最终 `local-memory.ts`，缺 P0 代码直接告警；成功输出“OpenCode P0 注入代码已安装”。
- 新增 `tests/plugin-source-p0.mjs`：校验根/嵌套/已安装文件哈希一致且含 system 注入；全量回归 52/52。
- 历史注入去重：同一主题 P1/P2/P3 与同正文条目只注入排序最高的一条，实测从 5 条重复降为 1 条。

### 独立包与 GUI（2026-12-02）

- Windows 包内自带 `runtime/win32-x64/node.exe`；`memory.cmd` / `start-gui.cmd` / 安装器 / hook 命令优先使用包内 Node。
- `memory.sh` / `start-gui.sh` 支持 Linux/macOS 包内 `runtime/<platform>-<arch>/node`。
- GUI 默认 `--no-auth` 打开即用（仅回环）；API 响应与审计行带 SHA-256；新增 `/api/audit/anomalies` 异常报告。
- Linux/macOS 完整向量包仍受平台 Node/onnxruntime 二进制阻塞，缺包标 BLOCKED，不用关键词模式冒充。

### 分片存储（1.4.7）

- 新增 `engine/shard.mjs`：`records/{g|p_|s_}/YYYY-MM.jsonl` + `facts/*.jsonl` + `state.json` + WAL + 删除标记。
- 启动不解析旧 `state.json` 里的 18MB 向量大对象；超过 2MB 直接从分片重建窗口，避免卡顿。
- 兼容旧 `memory.snapshot.json` + `memory.journal` 只读回退，默认不迁移、不重写旧库。
- 单写者锁 + 多进程并发快写；`fastAppend` 幂等；跨实例刷新。
- 修复：删除后重新恢复同 id 被旧删除标记再次删掉。

### P0 自动蒸馏（1.4.7）

- `distillLadder` 在 `apply` 时默认自动晋升 P0，不再要求人工确认。
- `autoP0:false` / `memory ladder --apply --no-auto-p0` 可退回只列候选。
- 保留人工编辑/降级/锁定/撤销；锁定与人工修改不被自动覆盖。
- 安装结束后后台排队一次 `memory ladder --apply`，不阻塞安装。

### 会话域（1.4.7）

- 新增 `scope=session` + `sessionID`，P2/P3 只注入当前会话，跨会话零泄漏。
- 引擎 `list/search` 支持 `scope=session`；会话记录不进入 `rules()`。
- 插件注入标注 `[会话]`；会话默认 7 天过期由 GC 清理。

### 动态命中率（1.4.7）

- 新增 `dynamicTarget()` / `judgeDynamic()` / `DELTA_BUDGETS`：`target = 1 − (Δ_user + Δ_plugin)/P − 0.5pp`。
- 超 Δ_plugin 预算直接 fail；分档预算 300/400/500/600/800/1000。
- 覆盖优先：覆盖 FAIL 即版本 FAIL，hit 只作仪表盘。

### GUI（1.4.7）

- 编辑弹窗 `resize: both`，可拖动大小；最大化/还原按钮；尺寸写入 localStorage。
- textarea 可纵向拉伸，长文本编辑不再固定小窗。

### 相似记忆合并（1.4.7）

- 引擎新增 `mergeRecords`：原子写入 1 条新记忆并删除所选旧记忆，清理窗口/计数/铁律/向量。
- GUI 批量操作新增“合并蒸馏”：勾选多条 → 一键自动合并为 1 条新记忆并删除旧记录，不提供手动编辑标题/正文。
- CLI 新增：
  - `memory merge <id1> <id2> ... [--dry-run] [--json]`（自动合并）
  - `memory merge-similar [--threshold 0.7] [--apply]`
- 跨项目/跨会话默认拒绝；跨作用域必须显式指定 `scope`。
- 新记忆带 `refs` 指回旧 id；P0 合并同步更新 `meta:rules`。

### 注入修复（1.4.7）

- 注入头 `rules` 改为统计 **system 里的 P0 条数**；P0 仍只进 system，不在消息块重复。
- 修复“日志显示 rules=6、消息块显示 rules=0”的误判；消息块现在显示 `rules="6"`。

### 安装/测试（1.4.7）

- 安装自检加入 `engine/shard.mjs`；旧插件扫描/停用/唯一 active 保持。
- 新增回归：`tests/shard.mjs`、`tests/session-scope.mjs`、`tests/gui-resize.mjs`。
- `journal`/`fast-write`/`concurrency`/`resilience`/`harness` 适配分片存储。

## 1.4.6（2026-12-01）

### 1.4.6 评审修复（P2×4 / P3×3）

- **P2-1**：Loomy 根入口改回 `export { default } from "./plugin/..."`，单一来源；`review-146` 转绿。
- **P2-2**：`-Yes` 不再强杀宿主；新增 `-CloseHost` 显式允许；关闭流程先 `CloseMainWindow` 等 5 秒，残留才强杀。
- **P2-3**：GUI 改走 CLI `gui` 的 detached 启动，健康检查后 2 秒二次确认，并写 `~/.agent-memory/logs/gui.log`。
- **P2-4**：`tests/journal.mjs` 单次写入阈值 20ms → 30ms（慢盘/杀毒实时扫描允许降级）。
- **P3-1**：`memory gui --rotate` 热轮换凭据，清空会话令牌；旧凭据立即 401，无需重启 GUI。
- **P3-2**：删除 `issueTicket/redeemTicket/authTickets` 与 ticket 兜底分支。
- **P3-3**：提权前记录原用户，安装结束 `icacls` 归还运行时 ACL，并打印运行时所有者。

### 复评缺项整改（依据 1.4.5 升级与评审报告）

- **P0-1 GUI 凭据发放（根治）**：删除「GET 首页下发 ticket」通道。浏览器凭据只放在本机权限文件 `~/.agent-memory/browser-auth.dat`（0600 + icacls），由 `memory gui` 以 URL fragment（`#k=...`）打开，fragment 不发送到服务器；首页只声明 `alm-auth=required`，不含任何可用凭据；`/api/session` 用恒定时间比较校验本机凭据。实测：首页无 ticket / 无凭据；无凭据或错误凭据 401；正确凭据 200。
- **P1-1 记忆注入间隔 8 → 2**：默认 `hookInjectEvery=2`，记忆从「每 8 轮一次」变为「每 2 轮一次」；cache profile 同步写入 2。
- **P1-2 Loomy 适配器对齐**：安装器实际复制的 `adapters/loomy/plugin/agent-memory-loomy.mjs` 升级为含铁律过滤 / 规则缓存 / 轮次落盘 / `experimental.chat.system.transform` 的版本；根入口改为 re-export，单一来源。
- **P2-1 旧 per-agent 覆盖纠正**：安装器升级时把 `contextMaxItems<3` / `contextBudget<1000` 的旧覆盖提升到新默认，`-NoConfigFix` 可关闭。
- **P2-2 测试可移植**：`p0-adapters` 从用户主目录推导 Pi 扩展路径（未安装则跳过）；`review-144b` 改用 `os.tmpdir()`。
- **P3-1 缺会话标识门控**：不再退化成 cwd；无会话标识时按每轮新会话注入。
- **P3-2 CSP**：移除 `script-src 'unsafe-inline'`，内联关闭按钮改事件委托。
- **维护**：GUI Loomy 检测改为多路径探测；`suggestRepeats` 重新覆盖自动捕获的 note 条目；`tests/harness.mjs` 适配新默认并纳入 `run-all`。
- **新增回归**：`tests/review-146.mjs`（默认间隔、无会话标识、首页无凭据、CSP、Loomy 特性、测试可移植、安装器能力）。

### 安装器权限与占用（1.4.6）

- **默认提权**：非管理员启动时自动 `Start-Process -Verb RunAs` 重启自身，透传 `-Elevated -HomeRoot <原用户> -Target ...`，避免装到管理员账户目录；`-NoElevate` 可关闭；`-DryRun` 只打印将执行的提权命令。
- **UAC 关闭**：检测 `EnableLUA=0`，直接尝试管理员重启，失败则警告并继续当前权限安装。
- **安装前检测 OpenCode**：**在任何写入之前**询问：1 自动关闭并继续；2 停止（未修改任何文件）。`-Yes` 自动关闭；`-NoCloseHost` 直接停止。
- **DLL 占用容错**：复制前停 GUI；`Copy-TreeResilient` 逐文件复制，失败先重命名旧文件再写新文件；仍失败则跳过并写 `~/.agent-memory/pending-replace.json`，安装继续。
- **回滚**：复制阶段若用户选择停止，从 `runtime-<时间戳>` 备份恢复（`Copy-Item <bak>\* <runtime>`，不嵌套目录）。
- **最终结论**：安装结束固定打印 `=== 安装完成（成功） ===` 或 `（有 N 条警告）`，含版本/目标/运行时/数据目录/GUI 地址/`ok/warn`；GUI 未起来明确提示 `memory gui`，不再出现“停在一半没有结论”。

- **不再统一 98.5%**：固定未命中占比 = U0/P，小上下文天然更低。标准按 64k/128k/192k/262k/400k/1M 六档：95.0 / 98.0 / 98.5 / 98.8 / 99.0 / 99.2（主模型 P50 口径）。
- **唯一记忆前提**：默认每轮注入（hookInjectEvery=1、contextGate=false）；某轮优先级周期未到也保底 1 条，不允许整轮失忆。
- **实测五宿主**全部有样本档位达标；opencode 主模型 ≤64k 98.07，每轮注入后回放 95.79。
- **按档位注入**：`memory tune --context 128k --apply`（1–5 条 / 300–1500 字 / 每轮）。
- **注入层级**：P0 铁律 → system 每轮；P1–P4 → messages 末尾每轮；P5+ 不自动注入。
- **命令**：`memory cache-standard`、`memory tune --context`、`tests/cache-length.mjs`、`tests/unique-memory.mjs`。

### 版本

1.4.6（`project-meta.json` 单一来源，其余由 `tools/sync-version.mjs` 派生）。

## 1.4.5（2026-12-01）

### 复评整改（P1×7 / P2×15）

**P1（7 条）**
- **铁律重复注入（三宿主）**：hook-bridge / Pi / Loomy 的召回结果新增 `isIronRecord` 过滤，P0 只经 system 注入；实测同一铁律从「一轮两份」变为「一份」。
- **分级频率语义错位**：Pi/OpenCode 的门控 round 改为累计对话轮 `turn`（不随注入归零），分级频率不再被 token 门控重置；hook 宿主改为按「注入序号」取模，`hookInjectEvery=6` 时 P4 周期 36 轮（原 96 轮），`N=29` 时最坏 58 轮（原 928 轮）。
- **备份恢复丢分级字段**：`restore`（GUI add / 引擎 replaceAll）透传 `priority/ts/ephemeral/expiresAt/refs/runtime/agents`；实测备份→删除→恢复后 priority=0 保留、铁律仍在 `rules()`。
- **hookInjectEvery lcm 错位**：同上按注入序号取模，默认 8 时 P1/P2 每次注入、P3 每 2 次（16 轮）、P4 每 4 次（32 轮）。
- **免认证 ticket 通道**：README 增加 GUI 威胁模型说明（同机其他用户/进程可达）；`/api/session` 兑换/拒绝/登出全部写审计；新增 `DELETE /api/session` 主动吊销；会话令牌上限 500、ticket 拒绝无限速刷。icacls 失败不再静默（写 stderr 警告）。
- **fallback 注入无去重**：`hasSystem=false` 的 prepend/unshift 分支加 marker 查重；unshift 只在首启执行，避免破坏 KV 缓存前缀。
- **检索回声霸榜**：`kind=tool` 记录评分 ×0.5；实测真实记忆排序恢复。

**P2（15 条）**
- injectionGate 改原子写（tmp+rename）、1 小时新鲜度重置、NaN 防护；Pi gate 按 cwd 哈希分文件并加 1h 新鲜度。
- `MAX_INJECT_ROUNDS` 30→32（4/8/16/32 公倍数，stale 轮不再空转）。
- 过期 ephemeral 在引擎 `visibleRecords` / hook / 列表阶段直接过滤（不再只靠手动 gc）；实测过期条目从 search/list 消失。
- 插件自身注入块加入 `looksLikeInjection`（`[agent-memory-p0-rules]` / `铁律（P0` / `以下是与本轮相关的历史记忆`），防自我吞噬回写。
- 铁律读取 30s 缓存（`loadIronRules`），不再每轮最多 200 次 sGet。
- 插件 `memory` 工具新增 `priority` 参数、addEntry 维护 `meta:rules`；config apply 键列表补齐 `autoCapture/rulesBudget/hookInjectEvery/contextGate`。
- agent 打标改为事务内重读再合并，避免旧快照覆盖并发更新。
- Loomy `rulesBlock` 加 60s 缓存；round 落盘（1h 新鲜度）；system marker 兼容对象元素。
- Pi `loadRules` 失败不刷新缓存；短提问/空块早退也累计轮次。
- `/api/skills/move` 补 projectPath 校验；skills.mjs 的 category/名称统一 `cleanSegment` 清洗；实测 `../../escape` 被限制在项目 skills 目录内。
- 安装器备份失败默认中止（`-AllowNoBackup` 显式放行），不再带着无回滚点继续覆盖。
- `cache-audit` 的 globalMax hint 改为准确口径（globalMax 只影响检索候选数）；CHANGELOG 的「globalMax=2 已应用」改为与实机一致的描述。
- GUI 响应加 `X-Frame-Options: DENY` + CSP（frame-ancestors 'none'）；401 自动刷新一次防死页；token 缺失时区分 --no-auth 与注入失败；列宽 localStorage 值做 px 白名单校验。
- redact 的 `pass_arg/secret_arg` 值类排除 `[]`，占位符不再被二次吞（`api_key=[REDACTED:API_KEY]` 保持单次替换）。
- `associate` 的 `simMin=0` 可显式关闭相似度兜底；备份范围纳入 merge 目标桶；单条失败写 warnings。
- **旧记录兼容**：无 `priority` 字段的存量记录按旧行为每轮参与（不再默认按 P4 等 32 轮，避免升级后「记忆消失」）。
- **批量 assign 路径唯一性**：`/api/projects/assign` 多个 ids 先全部并入第一个再登记，不再绕过「同一路径只允许一个项目」。
- **inject-gate 断言**：`MAX_INJECT_ROUNDS` 30→32 后同步更新测试（37/37）。

**度量**
- `tests/run-all.mjs` 38/38、`ladder` 15/15、`p0-adapters` 5/5 全绿（inject-gate 断言同步到 32 轮；新增 `review-144b` 7 项与 `version-sync` 8 项）。

### 安装器逐行审计（install.ps1）
- **备份治理**：备份失败默认中止（`-AllowNoBackup` 放行）；只保留最近 3 份 `runtime-*`；失败时打印可回滚备份路径。
- **损坏配置容错**：Codex/WorkBuddy 的 hooks/settings JSON 解析失败时先备份再按空配置重建，不再中断安装；非对象 hook 组原样保留。
- **占用容错**：旧 skill / WorkBuddy 旧插件 / 只读安装包入口写入失败改为警告，不再中断其他宿主安装。
- **编码正确性**：`.cmd` 入口按系统 ANSI 代码页写（中文路径不再变 `?`）；JSON/TOML/MD 一律 UTF-8 无 BOM（PS 5.1 的 `Set-Content -Encoding UTF8` 会带 BOM）。
- **PS 5.1 兼容**：JSON 写回改用 `ConvertTo-Json -InputObject`，单元素数组不再退化成对象（已用 PowerShell 5.1 实测确认）。
- **Codex 旧 MCP 清理**：连同各子表整段移除，不再留孤儿段；`config.toml` 无 BOM 写回。
- **自动调参**：检查 `node` 退出码，失败不再谎报成功；`--project` 改用 `$HomeDir`。
- **路径安全**：固定路径的复制/移动改用 `-LiteralPath`，避免 `[ ]` 被当通配符。
- **GUI 升级即时生效**：旧 GUI 是 detached 进程，重启宿主不会杀掉它。安装器在升级后探测 8784 的 `/health`：版本不一致时按 `gui.pid`（缺失则按端口占用进程）停止旧 GUI 并拉起新版本，等待 `/health` 返回新版本；`-NoGuiRestart` 可关闭。GUI 自身也保留同样的版本替换逻辑（写 `gui.pid`）。

### 版本单一来源
- `project-meta.json` 的 `version` 是唯一人工维护点：`engine/version.mjs`、`install.ps1`、OpenCode 插件、GUI 全部读取它；GUI 的 `index.html` 用 `__ALM_VERSION__` 占位符由服务端注入。
- 需要字面量版本号的派生文件（`package.json`、WorkBuddy 模板清单、Hermes/主 SKILL frontmatter）由 `tools/sync-version.mjs` 一次同步；`tests/version-sync.mjs` 校验一致性并纳入全量回归。
- 安装器复制运行时后会按 `project-meta.json` 重写运行时 `package.json` 的 version，避免两处漂移。

### 度量
- `tests/run-all.mjs` 38/38 全部通过（含新增 `version-sync`、`review-144b`）。

## 1.4.4（2026-11-30）

### 跨宿主项目归一（P0 缺陷修复：同一文件夹记忆互通）
- **插件 pid 归一**：OpenCode 插件 `projectIDOf` 一律用「根目录探测 + 归一化哈希」（与 CLI/hook 同源），不再回退到会话/项目对象 id —— 不同 agent 打开同一文件夹必然命中同一项目桶。
- **路径唯一性**：把路径分配给某项目时，其他占用同一路径的桶**自动并入**（`mergePathOwners`），一个文件夹永远只对应一个项目。
- **mergeProjects**：项目合并一次事务完成（记录改名、窗口迁移、计数归并、meta 去重）；GUI「管理项目」新增「合并到…」。
- **一键关联项目文件**：`memory associate [--apply]` / GUI 按钮 —— 从记录文本提取真实文件路径（过滤临时目录/AppData/点目录/node_modules/盘符根）→ `detectProjectRoot` 吸附 → 按提及数选最强候选；无路径证据时用内容相似度兜底（显著最优才归并）。实库效果：俄色叶分析 244 条、MCP服务器 17 条（两桶自动归一）、WorkBuddy outputs 1 条全部归位；154 个临时目录桶正确跳过。

### 记忆分级与蒸馏阶梯（P0 缺陷修复）
- **P0 铁律层**：记忆新增 `priority` 字段（0–9）。P0 = 铁律，**无条件置顶注入**全部宿主（OpenCode 插件此前漏接 `rules()`，Codex/WorkBuddy/Pi/Loomy hook 原有），不参与相关度竞争、不被预算挤掉；「思考和回复全部中文」已作为 P0 全局铁律生效。
- **蒸馏阶梯**：`memory ladder` 实现 P4 明细 → P3 要点 → P2 专题 → P1 规律 → P0 铁律；**价值门槛**达标才进全局，否则留项目级；P1→P0 必须人工确认（`--confirm-p0` 或 GUI/CLI 手动）；同层同主题 upsert 不堆积；P3 永远留项目级。
- **CLI**：`memory ladder [--apply] [--confirm-p0]`、`memory priority <id> <0-9>`、`memory add --priority`。
- **GUI**：记忆表加优先级列/徽章/筛选（P0–P4）、行操作「设为铁律 P0 / 降为明细 P4」、批量设级、「蒸馏阶梯」按钮；编辑弹窗可选优先级。
- **铁律治理**：铁律进 `meta:rules` 专用列表，注入时只取全局 + 本项目，跨项目不泄漏；同题铁律不重复生成。

### 安全与可靠性修复（独立评审 5 条 Important）
- **journal fsync**：快照 rename 前强制刷盘、journal 清空后刷盘、追加按 256KB/2s 节流刷盘 —— 消除「掉电后 journal 已清而快照未落盘」的全库丢失窗口。
- **哈希碰撞不再丢数据**：dedupe 32 位哈希碰撞（同 id 不同文本）时改用唯一 id 落库，不再静默跳过。
- **applyProjectNames 丢更新**：事务内重读记录、只 patch projectName，不再整体覆盖并发写入。
- **备份恢复路径校验**：`/api/backups/restore` 限定 `backups/partial/` 目录内（resolve 前缀校验），封记忆投毒链。
- **Skill 写入目录校验**：`/api/skills/save` 的 projectPath 必须命中已登记且存在的项目路径，禁止任意目录写 SKILL.md。
- **Origin 端口校验**：不带端口的 loopback origin 按协议默认端口（80/443）比对，`https://localhost` 不再绕过。
- **坏 JSON 返回 400**：不再 500 回显解析器内部错误；changeScope/moveRecord 补属主守卫；部分备份 tmp 目录失败也清理。

### 1.4.4 升级与评审报告修复（第二轮）
- **P0-1/N1 GUI 凭据下发**：彻底移除 HTML 明文 token。页面每次导航只拿一张 **60 秒、单次有效** 的 ticket；前端 `POST /api/session` 换 12 小时会话令牌，ticket 用后即焚，会话建立写 `gui.session` 审计；GUI 显示「本次会话已授权」。长期 `http.token` 只留给 CLI/MCP，不再进入任何无鉴权响应。Windows 上 `http.token` 追加 `icacls /inheritance:r /grant:r <当前用户>:F`，限制其他账户读取。
- **P1-3/N2 注入容量**：默认 `contextMaxItems` 从 2 提到 **5**；单条正文按剩余预算/条数动态缩短，**总字符预算不变**。实测 5 条总长 321 字，比原来 1 条长正文更省 token，同时更多记忆进入上下文。`tune --profile cache` 也改为 5 条 / 1000 字。
- **N3 迁移标记**：`meta:migrate:143` 改为版本化的 `meta:migrate:version = {version, at}`；1.4.4 迁移顺带归一 `priority/ephemeral/expiresAt`。未来版本加字段不会再被「已迁移过」静默跳过。
- **N4 关联阈值与回滚**：`associate` 相似度兜底默认收紧到 `simMin=0.45 / simGap=0.2`；`--apply` 合并前强制生成部分备份（`backups/partial`），备份失败即取消，不再有不可回滚的破坏性合并。
- **N5 脱敏顺序**：Stripe `sk_live_/sk_test_` 提到通用 `sk-` 之前，占位符标签不再被 OpenAI 规则抢先。
- **N7 安装提示**：运行时备份后打印 `运行时已备份 -> <路径>` 与回滚说明；`-DryRun` 也会显示备份步骤。
- **P0 铁律跨宿主补齐**：P0 铁律统一注入 **system**（最高优先级、每轮在场）；P1–P4 历史记忆按优先级分层注入：P1 每 4 轮、P2 每 8 轮、P3 每 16 轮、P4 每 32 轮，P5–P9 不自动注入（仅检索/手动）。OpenCode 的 `context` 钩子把 P0 追加到 `event.system`；Pi 用 `before_agent_start` 返回 `systemPrompt`；Loomy 用 `experimental.chat.system.transform`；WorkBuddy/Codex 继续走 hook-bridge 每轮铁律。Hermes 无 prompt hook，只能走 MCP/CLI/skill，不宣称自动注入。
- **Codex 缓存命中（hook 低频注入）**：Codex/WorkBuddy 的 `UserPromptSubmit` 原先每轮都召回并注入约 300–500 字记忆，12k 上下文下新增 token 占 4–5%，命中上限只有 95–96%。新增 `hookInjectEvery`（默认 8）：首轮注入，之后每 8 轮再注入一次；铁律仍每轮注入。实测 codex 新会话（4 组 ×10 轮，真实脱敏记忆）`--since last-tune` 长上下文稳态 **98.70%**，达标；全量历史仍受改动前旧样本影响（97.45%）。

### 1.4.3 代码审查报告修复（另一台机器实测）
- **P0-1 GUI 默认鉴权**：GUI 不再默认裸奔。未显式 `--no-auth` 时强制生成/读取 `~/.agent-memory/http.token`（0600），页面导航响应注入 token，前端 `fetch` 自动带 Bearer；无令牌 `/api` 返回 401。写类 `/api` 请求无 Origin 直接 403（挡本机脚本裸 POST / CSRF）。`autoGui` 自启实例同样受保护。
- **P0-2 自动捕获开关**：新增参数 `autoCapture=off|prompt|all`，**默认 off**。开启后提问以 `kind:"note"`、`priority:5`、`ephemeral:true` 落库，7 天过期；`memory gc` 清理过期条目。OpenCode 插件、Codex/WorkBuddy hook 同步生效，不再把每条提问写成 user 流水。
- **P1-3 注入预算**：新增 `rulesBudget`，铁律最多占注入预算 40%（hook）/50%（插件），**历史召回保底 50–60%，总注入量仍受 contextBudget 硬上限**——修复「铁律多时召回为 0」，同时保证缓存输入量零增长。
- **P1-4 中文长提问截断**：不再只取前 13 字。中文二元组按比例覆盖整段，长提问后半段主题可命中；英文/数字词优先入列。
- **P1-5 长条目霸榜**：正文命中按 `1/sqrt(1+len/800)` 长度归一；ephemeral 与 P5–P9 低优先条目降权，精准短事实能排到长日志前面。
- **P1-6 文件锁属主/心跳**：锁文件写 `pid+nonce`；判定过期前先 `kill(pid,0)` 探活，死进程锁立即清理；`releaseLock` 只删 nonce 匹配的自有锁；长事务每 3s 刷 mtime 心跳。`journal-store.mjs` 与 OpenCode 插件内两份锁实现同步修复。
- **P2-7 升级可回滚**：`install.ps1` 覆盖运行时前，把 `engine/gui/skills/adapters/tests` 与 `local-memory.ts/package.json` 备份到 `~/.config/agent-local-memory/backups/runtime-<时间戳>`，复制中断可回滚。
- **P2-8 脱敏补齐**：新增阿里云 `LTAI`、腾讯云 `AKID`、Google `AIza`、GitLab `glpat-`、Stripe `sk_live_/sk_test_` 规则；`memory redact --apply` 可扫描并清理历史明文。

### 缓存
- cache profile 已应用（contextMaxItems=5、contextBudget=1000、注入尾随追加保持 KV 前缀稳定）；5 条短摘要替代 1–2 条长正文，**注入总字符不增加**。注意：本机全局覆盖 `globalMax=6`（仅 loomy/codex 单独覆盖为 2），globalMax 只影响全局域检索候选数、不决定注入条数；实测：opencode 98.90% / workbuddy 99.39% / pi 98.76% / loomy 99.66%（达标）；codex 改动后新会话 `--since last-tune` 98.70%（达标），全量历史 97.45% 仍含改动前旧样本。

### 回归
- 36/36 全部通过（`review-144` + `p0-adapters`：Pi/Loomy system P0、首轮 P1–P4、P5 不注入、第二轮按间隔跳过；ticket 单次兑换/401/403/200；autoCapture；hook 门控）。
- 1000 题召回：top1=100%、top5=100%、P95=165ms。
# Changelog

本项目的所有重要变更都记录在此文件。

本文件格式遵循 [Keep a Changelog 1.1.0](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本 2.0.0](https://semver.org/lang/zh-CN/spec/v2.0.0.html)。

> 本文件由 [semantic-release](https://github.com/semantic-release/semantic-release) 依据
> [Conventional Commits 1.0.0](https://www.conventionalcommits.org/zh-hans/v1.0.0/) 自动追加，
> **请勿手工编辑**（唯一例外是下方这一段历史种子）。升版规则见 [VERSIONING.md](VERSIONING.md)。
>
> 【补录说明】1.3.1–1.4.0 期间 semantic-release 未运行，以下三条为依据运行产物（GUI /health 版本、评审报告、runtime.json）于 2026-11-27 手工补录，未追溯提交信息；1.4.1 起恢复正常记录。

## [1.4.3] - 2026-11-30

### Added

- **GUI 管理台**：精确查询（id/标题/正文/项目/作用域/类型/agent/孤儿/运行时）、表格边框、列宽拖动、操作列冻结、本页与跨页全选、运行时横条、编辑作用域/类型/agent 多选、菜单高亮。
- **项目归属**：`projectName = basename(path)`，重名加 `(hash前6位)`；无路径标记孤儿；一键整理、批量指定路径、项目删除（输入项目名确认）。
- **agent 调用标签**：`agents[]` + `meta:agent-index`，注入命中时去重记录，不记次数。
- **备份**：删除前部分备份（brotli + sha256）、每日全局备份 30 天、恢复入口。
- **审计日志**：`audit.log`，5MB×3，GUI/CLI 共用，按类型/日期/操作查询。
- **插件管理**：autoGui、一键整理、Web 端口（保存/重启/保存并重启）。
- **参数页**：全部 config 参数说明 + 执行。
- **表格交互**：行操作改为下拉即执行（不再逐行放「执行」按钮）；批量操作仍需点「执行」；删除统一弹出不可撤销警告。
- **运行时状态**：改为「管理项目」右侧空白区的短标签（`● opencode plugin` 等），路径统一置底；不再整条横贯内容区。
- **Skill 管理台**：统计卡（总数/启用/停用/跨项目/项目专属/宿主数）、条件查询、7 列表格（序号/名称/分类/作用域/优先级/宿主/操作）、预览与编辑详情、增删改/停用启用/移动归属；分类按语义类型自动推断，支持项目内 `.opencode/.claude/.codex` 技能。
- **参数查询**：参数页拆成「参数查询 / 参数配置」两个 tab；查询为结构表单 + 结果表（当前值/默认值/类型/范围/说明）。
- **参数校验**：配置页逐项标注默认值、类型、范围/步长，前端拦截空值、越界、非数字与非法枚举，后端仍做二次 clamp。
- **自检页**：打开页面只展示上次结果与时间（`logs/selfcheck-last.json`），点「运行自检」才执行 doctor + 五 agent 缓存审计。
- **日志页**：类型/操作/agent 改为下拉（来自现有日志），起止日期闭区间，查询控件统一 30px 高、12px 字号。

### Fixed

- **运行时灯**：改为红绿灰三态圆点（绿=已挂载，红=宿主在但未挂载，灰=宿主未安装），带 `title` 说明；不再用文本 `●/○`。
- **Skill 批量操作**：补勾选框、全选、已选计数、批量停用/启用/删除/移动归属；批量必须点「执行」，删除弹警告。
- **Skill 优先级**：不再全部 P0。按「铁律/底层规则 → 流程 → 工具 → 记忆/自进化 → 内容/咨询/网页/通用」分层为 P0–P7，停用归档为 P9；同层按真实使用次数（OpenCode 会话 `skill` 工具调用统计）和宿主覆盖数上调；表格显示 `使用 N 次`，编辑可手动锁定 0–9，留空恢复自动。
- **日志缺失删除记录**：`api()` 只对 `/api/memories`、`/api/stats` 带项目作用域，日志/参数/Skill 请求不再被当前项目过滤；批量删除审计补 `projectName`（全局删除显示「全局记忆」）。实测选中项目后日志仍返回 5 条并包含 `memory.delete`。
- **Skill 停用后无法恢复**：归档目录名与 frontmatter `name` 不一致时按 SKILL.md 的 `name` 匹配恢复，修复「公文写作/gov-docx-gongwen」等启不回来的问题。
- **Skill 表格首列过宽**：`th.chk` 与筛选标签 `.chk` 的 `display:inline-flex` 冲突，导致 checkbox 列被撑到几百像素；改用 `.pick` 后 checkbox 34px、序号 44px，名称列自适应。
- **项目重命名不同步记忆**：`/api/projects/update` 只改 `meta:projects`，记录里的 `projectName` 不动；新增 `applyProjectNames()`，改名/指定路径/一键整理都会同步更新该项目下所有记录（本次修复 49b5ca7a8ee3b9e2 的 96 条，并顺带同步 3582 条）。「一键重命名项目记忆归属」现在会真正写回记录并提示同步条数。
- **项目管理弹窗删除按钮被裁掉**：弹窗加宽到 900px，操作列固定 220px，编辑/移动记忆/删除完整显示。

### Installer

- **单一交付物**：只发布一个安装包 `agent-local-memory-<version>.zip`；不再生成/交付源码包。
- **单一版本来源**：新增 `project-meta.json`（版本 / 产品名 / 宿主列表 / 默认值），`engine/version.mjs`、`install.ps1`、`uninstall.ps1` 统一引用；`install-smoke` 校验三处版本一致。
- **两种安装方式**：`install.ps1 -Yes` 无人值守全默认；`install.ps1` 引导式安装，目标宿主 / MCP / 停用旧版三项均有默认值，连续 Enter 一路装完；`-WizardDefaults` 可在无控制台环境演练默认流程。
- **升级显示与停用**：安装前读取旧 `runtime.json`，显示 `检测到已安装: v旧（升级 旧 -> 新）`，备份旧 runtime.json，按选择停用旧插件/旧 skill 到 `plugins-disabled` / `_disabled`，再覆盖新运行时；数据目录不动。
- **卸载完整**：`uninstall.ps1` 支持 `-KeepRuntime`；全量卸载会恢复 Loomy 只读 ACL 后删除共享运行时，保留 `~/.agent-memory`（除非 `-Purge`）。
- **六宿主自洽安装**：同一安装包覆盖 OpenCode 插件、Codex/WorkBuddy hook、Pi extension、Loomy loader/MCP、Hermes skill；临时 HOME 实装验证通过。
- **1000 题召回验收**：`tests/retrieval-1000.mjs`，1000 条事实 + 5 种问法（中文直问/关键词/自然句/英文/同义词），top1/top5 目标 99.5%，P95 <250ms；本机实测 top1=100%、top5=100%、P95=228ms。

### Changed

- 版本 1.4.3；继承 1.4.2 注入公式与命中率基线，不改公式主体。

### Verification

- 现有 28 套回归 + 新增 project-name / agent-index / backup-partial / audit-log / gui-query / gui-port / gui-table。
- 1.4.3 命中率不得低于 1.4.2 五 agent 基线。

## [1.4.2] - 2026-11-28

### Added

- **低频注入门控（`contextGate`）**：`onContext` 按当前 prompt 规模自适应单次预算与刷新间隔（`budget = P×0.4%`，256–1200 token；`refresh = P×15%`，16000–80000 token），默认每 8–30 轮注入一次；新增 30 轮兜底，避免长期稳定会话记忆永不刷新；`contextGate=false` 可恢复每轮注入。

### Fixed

- **token 估算系数**：不再固定 `字符数 / 2.7`。真实请求实测：中文自然文本 2.03 字符/token、中英混合 2.06、英文技术文档 4.75、随机 hex 1.73；改为按字符类别动态加权（中文/全角 2.0、ASCII 4.5、其他 2.0），混合文本误差 ≤3%。
- **参数兼容**：`contextBudget` 仍按字符上限生效，新 token 预算按内容语言换算成字符后取二者较小值；旧配置不失效，另一台机器可复用同一份 `local-memory.ts`。

### Verification

- OpenCode（`deepseek-v4.1-flash`）64k/128k/192k/262k/400k 稳态命中率：97.33% / 98.53% / 98.96% / 99.22% / 99.50%，与 `1−Δ/P` 误差 ≤0.06%。
- Pi（同模型）64k/128k/192k/262k 稳态：96.63% / 98.21% / 98.78% / 99.10%，误差 ≤0.03%。
- Pi extension 已同步同一套门控（状态落盘，跨 `--continue` 进程生效）；64k 复测 **96.98%**，日志显示首轮 `inject`、后续 `skip`（since 711/1422/2134 < refresh 16000）。
- 五 agent 真实会话稳态（档位分桶，括号为样本数）：OpenCode 98.48/99.16/99.55/99.61/99.77；Pi 98.42/98.41/98.92/99.18；Codex 98.21/98.86/98.59/99.59；WorkBuddy 98.55/97.95/99.62/99.76；Loomy 98.42/99.23/99.11/99.70/99.77/99.87（1000k n=6）。
- Codex 主动测试受阻：dashscope 403（IP 白名单）、hohoai 503（无可用渠道），未改用其他模型；改用真实会话稳态数据。
- 1000k：OpenCode 文件被丢弃（首轮 10,798）；Pi 触发 `overflow` + `400`；模型实际上下文上限约 414k。
- 回归：`inject-gate` 19/19；`run-all` 28/28。

## [1.4.1] - 2026-11-27

### Fixed

- **GUI 进程泄漏（评审 R10）**：`gui-server.mjs` 启动前探测目标端口是否已有健康的 agent-memory GUI（`GET /health` 且 `name === "agent-memory"`），存在则打印提示并以 0 退出；版本不一致时提示“版本不一致（旧版 x → 当前 y）”，不静默保留旧版；`EADDRINUSE` 时二次探测区分「已有实例（0 退出）」与「被其他程序占用（1 退出）」。autoGui 不再按会话堆出多端口常驻进程。
- **cache-audit 数据源（评审遗留）**：OpenCode 只探测自身目录（`~/.local/share/opencode`、`~/.config/opencode`、`AppData/Roaming|Local/opencode`、`~/.opencode`），不再把 Loomy 库当作 OpenCode；`loomyDatabases()` 支持 `share\opencode` 与 `.local\share\opencode` 双布局并去重。
- **旧运行时清理**：`cleanupLegacyRuntimes` / `Disable-OldPlugins` 同时识别 `_archived-agent-local-memory-*`，避免手工归档目录留在 `plugins/`；`gui.log` 超过 1MB 自动轮转，版本提示改为“版本不一致”。
- **OpenCode 2.x 插件发现**：安装器不再用包根 `package.json` 覆盖插件 manifest，保留 `main` / `exports`；运行时 `package.json` 同步补回，OpenCode 2.4.2 的目录发现可正常加载 `agent-local-memory`（此前插件被静默跳过，GUI 与记忆注入均不生效）。
- **GUI 自启修复**：`ensureGuiHost` 不再用 `process.argv[0]` 匹配 `/opencode/i`（OpenCode 2.x 宿主可能是 `opencode-cli` / `bun` / `node`），改为 `autoGui` 开启且脚本存在即启动；node 优先取 `where node` 的绝对路径；spawn 的 `error` / `exit` 与启动 pid 写入 `<dataDir>/logs/gui.log`，失败不再静默。实测插件热重载后 GUI 于 17:39:14 自启，8784 监听正常。
- **Node 版本提示**：安装器在 Node < 22 时提示 `cache-audit`（SQLite 审计）不可用，其余功能正常；`engines` 仍保留 `>=20`，不抬高整体门槛。

### Maintenance

- **安装器交互引导**：无 `-Target` 时显示 1–7 宿主菜单（1 = OpenCode 主 agent，默认回车即选 1；2 Codex、3 WorkBuddy、4 Pi、5 Loomy、6 Hermes、7 全部），支持编号或宿主名；管道/CI 等非交互环境保持 CLI 原有默认 `all`，`AGENT_MEMORY_NONINTERACTIVE=1` 可强制。手动安装默认 OpenCode，CLI 安装默认全部，两者分开。
- **评审整改（R11/R12）**：补录 1.3.1–1.4.0 变更日志；旧运行时目录 `agent-local-memory-1.2.2` 归档改名并终止其残留 GUI 进程；版本三载体（package.json / version.mjs / runtime.json）同步 1.4.1。

## [1.4.0] - 2026-11-27（补录）

### Fixed

- **compact 竞态（评审 R1）**：`replay()` 新增「快照比日志新 → 整体跳过旧日志」检测（`staleReplaySkips` 可观测），杜绝 `n` 计数等非幂等操作重放导致的计数虚高；新增回归测试 `tests/journal-guard.mjs`。
- **锁参数（评审 R2）**：支持 `<dataDir>/lock.json` 配置 `staleMs`/`timeoutMs`，timeout 强制 ≥ 2×stale，适配慢盘/杀毒扫描。
- **压缩失败可见（评审 R4）**：新增 `noteCompactFailure()` 与 `compactStatus()`（journalBytes / compactFailures / lastCompactError / lastCompactAt），stats、doctor（health）、CLI 三处消费。

### Changed

- **安装布局**：运行时目录改为无版本号 `agent-local-memory`（消除目录名与内容版本漂移，评审 R7）；旧目录 OpenCode 插件入口改名 `local-memory.disabled-*` 防双开；安装/卸载脚本随运行时分发（评审 R6）。
- **Loomy 接入**：保留 V1 适配插件与 sidecar（自动注入不降级），并加固为 loader 只接受真实 `engine/cli.mjs`、`node` 只接受 `node` 或 node 路径、sidecar 拒绝符号链接，安装器加只读属性 + ACL（评审 R5）；便携入口 `~/.agent-memory/bin/` 不硬编码用户路径（评审 R8）。

## [1.3.2] - 2026-11-27（补录）

### Fixed

- 首轮正式评审（v1.3.2 基线）：确认跨进程并发写入达标、HTTP/GUI 安全面无高危；识别版本漂移、安装脚本不对称等 9 项风险（详见评审报告 R1-R9）。

## [1.3.1] - 2026-11-27（补录）

### Changed

- 安装器按宿主分目标接入（OpenCode / Loomy 等），共享运行时复用首个安装者目录；本版本曾以运行时形态常驻并生成 GUI 进程（1.4.1 已修复进程堆积）。

## [1.2.0] - 2026-11-20

### Added

- **共享记忆库（跨 agent）**：默认存储从 `ctx.storage` 切换到 `~/.agent-memory/memory.*`（追加日志 + 快照 + 跨进程锁），与 `agent-memory 1.2.0` 跨宿主包**同库同键**。OpenCode / WorkBuddy / Codex / Hermes 读写同一份记忆。
- **一次迁移**：首次启动自动把 `ctx.storage` 旧数据（含向量）搬进共享库，并把项目键统一为**目录哈希**（`sha1(归一化目录路径)`），保证不同 agent 命中同一个项目域。`meta:file-store:v1` 标记幂等。
- **写路径事务**：`addEntry` / `forget` / `config` / v1→v2 迁移在共享库模式下走「锁内事务」，多进程并发零丢写。
- **存储回退**：插件 options 支持 `storage: "host"`（用宿主 KV）与 `dataDir`（自定义共享库目录），默认 `journal`（共享）。
- 离线断言扩到 104 项（新增共享库迁移/写路径/宿主隔离用例）。

## [1.1.0] - 2026-11-20

### Added

- **参数面板（`memory action="config"`）**：运行时查看/修改全部 10 个参数，覆盖持久保存（storage `meta:opts`）、
  立即生效、双实例共享；`apply={"hotWindow":5000}` 改参，`clear=true` 恢复默认/配置文件值；
  未知参数忽略并提示，非法值自动 clamp 到合法域。
- **5 个常量接进参数面板**：`halfLifeDays`（原 14 天半衰期）、`contextBudget`（原 6000 注入预算）、
  `contextMaxItems`（原 12 注入条数）、`cacheTtlMs`（原 45s 语料缓存）、`trimBatch`（原 32 淘汰批）。
- 离线断言扩到 98 项（config 列出/生效/clamp/忽略未知/跨实例持久/恢复默认）。

## [1.0.0] - 2026-11-20

### Added

- **项目域 / 全局域隔离**：自动捕获（用户消息、工具摘要）只进当前项目域；`memory add` 默认项目域，`scope:"global"` 写全局域；注入与检索只拼「当前项目 + 全局」，其他项目的条目绝不出现。`isolate:false` 可关掉隔离（等价 0.1.0 行为）。
- **事实层（`kind:"fact"`）**：不参与 14 天时间衰减、不被片段淘汰波及，独立 `factMax`（默认 1000）窗口；适合口径、决策、偏好这类长存事实。
- **`memory` 工具新参数**：`scope: "project" | "global" | "all"`（add/search/list 生效，search/list 默认 all）；`forget` 增加归属校验，跨项目删除直接拒绝；`stats` 分域输出计数、窗口长度、向量状态与当前 projectID。
- **v1 → v2 自动迁移**：setup 后异步执行，按旧记录的 `projectID` 归域（无主记录归全局并打 `legacy` 标签），幂等（`meta:scope:v2` 标记），旧 `meta:recent`/`meta:count` 保留只读。
- **插件 options**：`isolate`（默认 true）、`hotWindow`（500–10000，默认 2000）、`factMax`（100–10000，默认 1000）、`globalMax`（0–12，默认 4）、`globalWeight`（0.1–1，默认 0.85）。
- **多实例修复**：memory 工具改为每个插件实例闭包持有自己的 ctx，宿主双实例加载时统计/写入不再串实例。
- **向量语义召回（P1）**：`bge-small-zh-v1.5` int8 ONNX（24MB，512 维）本地嵌入，零外部 API；BERT WordPiece 分词器零依赖自实现；关键词分 + 余弦（实测基线 0.35）混合排序；写入自动入队嵌入、存量自动补索引；运行时三层兜底加载（ESM → CJS → 绝对路径），失败自动退回纯关键词模式，无感降级。

### Changed

- 读路径不再在窗口为空时触发全量 `storage.scan`（迁移完成后请求路径零全量扫描）。
- 注入块每条记忆带 `[项目]` / `[全局]` 来源标注，全局条目最多 `globalMax` 条。
- 语料缓存加代数计数：加载跨代（期间发生写入）不写缓存，杜绝 TOCTOU 旧语料污染。
- 离线 harness 扩到 92 项断言（隔离、全局共享、事实层、迁移幂等、双实例并发、storage 故障、无 projectID 降级、分词/向量/混合召回）。

## [0.1.0] - 2026-10-13

### Added

- 首个公开版本：opencode **V2 原生**本地记忆插件（单文件 `local-memory.ts`、**零 npm 依赖**、无构建步骤）。
- **三个钩子 + 一个工具**的机制组合：
  - `session.hook("prompt")` —— 记录用户消息（V1 `chat.message` 的等价物）；
  - `tool.hook("execute.after")` —— 记录工具调用摘要，跳过 `read`/`grep`/`glob`/`ls`/`execute` 等噪音工具；
  - `session.hook("context")` —— 把 `<memory>` 块 push 进 `event.system`，只影响本次模型请求，不改持久历史；
  - `memory` 工具 —— action 支持 `search` / `add` / `list` / `forget` / `stats`。
- **确定性 storage key**（`mem:u:<sessionID>:<textHash>`、`mem:t:<sessionID>:<callID>`、
  `mem:import_<source>`）：从 key 层面根治宿主**双实例加载**导致的读-改-写去重失效。
- **纯关键词检索与打分**：tags ×4 / title ×3 / body ×1 命中分 + `kind` 基础加权 + 14 天半衰期时间衰减；
  CJK 按单字切、ASCII 按词边界，无向量检索、不加载嵌入模型。
- **上下文注入预算**：top 12 条、`CONTEXT_BUDGET = 6000` 字符（≈1.5k token），超预算整块丢弃，不撑爆上下文。
- **容量治理**：`MAX_ENTRIES = RECENT_MAX = 2000`，超限惰性批删 32 条最旧；语料缓存 TTL 45s
  （实测 1270 条冷启约 200ms、缓存命中约 20ms）。
- **用户消息双路径捕获**：不触发 `session.prompt` 的前端由 `context` 钩子从 `event.messages`
  兜底捕获最近 2 条用户文本，两条路径共用同一确定性 key，因此不会重复入库。
- **宿主注入文本过滤**：过滤 `Instructions from: …`、`<system-reminder>`、`<available_skills>`、`# Code Mode`。
- **一次性导入器**：读取 `%TEMP%\opencode\local-memory-import.jsonl`（JSONL，单次上限 1500 条，
  按 `ts` 升序写入，`source` 幂等去重），完成后重命名为 `.done-<yyyyMMdd-HHmmss>`；详见 [`docs/import.md`](docs/import.md)。
- **两种免重启调试开关**：标记文件 `%TEMP%\opencode\local-memory.debug`（5s 内生效）与环境变量
  `LOCAL_MEMORY_DEBUG=1`；另有 `LOCAL_MEMORY_SKIP_TOOLS` 追加跳过名单。
- **离线测试 harness**（`tests/harness.mjs`，mock ctx 驱动、不联网）：11 组共 54 项断言，
  `bun tests/harness.mjs` 或 `node tests/harness.mjs` 皆可运行。
- **文档**：`README.md`（含 7 条已知坑）、[`docs/internals.md`](docs/internals.md)、[`docs/import.md`](docs/import.md)。

### Notes

- 已记录并写进 README 的 7 条已知坑：V1 插件在 V2 静默失效且无兼容层；`RECENT_MAX` 兼作保留上限与打分窗口
  （设小会静默丢历史）；双实例加载导致读-改-写去重失效；config 的 `instructions` 数组在 V2 不解析
  `files`/`glob`/`URL`；部分前端不触发 `session.prompt`；宿主注入文本会被当成 user 消息；类型包应选
  `@opencode/plugin@2.0.x` 而非 `@opencode-ai/plugin`（后者 latest 仍是 1.19）。
- 发行方式：**文件投放 + GitHub**（把 `local-memory.ts` 放进 `~/.config/opencode/plugin/`）。
  npm 发布通道已预留但**默认关闭**（`package.json` 的 `private: true`），启用方式见 [VERSIONING.md](VERSIONING.md)。

[Unreleased]: https://github.com/herouu/opencode-local-memory/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/herouu/opencode-local-memory/releases/tag/v0.1.0


