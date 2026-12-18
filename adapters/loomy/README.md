# Loomy 接入说明（OpenCode V1）

Loomy 桌面端内嵌 OpenCode 1.x（V1 插件接口），与 OpenCode V2 的 `{ id, setup }` 插件不通用。本适配器只服务 Loomy，**不修改** OpenCode V2 的 `local-memory.ts`、共享 skill 或其他宿主的配置。

## 组成

| 组件 | 位置 | 说明 |
|---|---|---|
| V1 适配器（唯一实现） | `{共享运行时}\adapters\loomy\agent-memory-loomy.mjs` | 每轮请求前注入记忆；异步写入用户消息 |
| 适配器配置 | `{共享运行时}\adapters\loomy\agent-memory-loomy.json` | CLI / node / 数据目录 |
| Loomy loader（只读） | `<LoomyRoot>\opencode\opencode\plugins\agent-memory-loomy.js` | 只做 `import` 转发，不复制实现 |
| MCP | `<LoomyRoot>\opencode\opencode.json` 的 `mcp.agent-memory` | `--agent loomy --data-dir <Home>\.agent-memory` |
| skill | `<LoomyRoot>\opencode\skills\agent-local-memory-journal\SKILL.md` | Loomy 专用副本 |

数据目录固定为 `<Home>\.agent-memory`，与其他 agent 共用同一份历史库，不会新建 `<LoomyRoot>\.agent-memory`。

## 项目归属

- 适配器每轮把**当前会话目录**作为 `--project` 传给引擎；引擎再从该目录向上找项目根（`.git` / `package.json` / `pyproject.toml` / `Cargo.toml` / `go.mod` / `AGENTS.md` / `.hg`），因此同一文件夹在 Loomy / OpenCode / Codex / WorkBuddy / Pi 下得到同一个项目键。
- 文件夹内没有上述标记时不做向上归一，**精确目录即项目**；长期项目建议在根目录放 `AGENTS.md`（或 `.git`）。
- 召回使用 `--scope all`，语义是**当前项目域 + 全局域**，不包含其他项目；跨项目必须由用户显式给出目录（CLI `--project`、MCP `projectDir` 或 GUI 切换项目）。

## 安装

```powershell
# 包根：复用已有共享运行时与历史库
.\install.ps1 -Target loomy

# 或单独执行（-Runtime 指向已存在的共享运行时）
.\adapters\loomy\install.ps1 -Runtime {共享运行时}
```

可选参数：

| 参数 | 说明 |
|---|---|
| `-Runtime` | 共享运行时目录（必填；包根安装会自动传入） |
| `-LoomyRoot` | 手动指定 Loomy 用户目录；默认自动发现 `C:\Users\Public\Loomy\*` |
| `-HomeRoot` | 数据目录的 home（默认 `$HOME`） |
| `-Verify` | 只校验 loader / 适配器 / MCP / skill 是否齐全 |
| `-Uninstall` | 移除接入，loader 与 skill 归档到 `opencode\agent-memory-disabled\` |
| `-DryRun` | 只打印计划 |

安装器会：

1. 备份 `opencode.json` 为固定文件 `opencode.json.agent-memory.bak`（内容未变则跳过，不再生成时间戳备份）；
2. 把 V1 适配器写入运行时 `adapters\loomy\`（唯一实现），写 sidecar；
3. 在 Loomy 的 `opencode\opencode\plugins\` 写只读 loader，转发到运行时适配器；
4. 清理错误位置的旧副本（`opencode\plugin\*`、`opencode\plugins\*`）并归档；
5. 写 `mcp.agent-memory`（带 `--data-dir`），清掉 `plugin` 数组里的 agent-memory 条目；
6. 安装 Loomy 专用 skill，应用 `agents.loomy` cache profile；
7. 将运行时适配器、sidecar、loader 设为只读。

## 为什么这样装

- **不写 `config.plugin`**：Loomy 每次启动会把该数组收敛为只剩自带的 `loomy-chat-headers.mjs`，写进去也会被覆盖。OpenCode 1.x 会自动加载 `<configDir>\plugins\` 目录，这是稳定路径。
- **不把 hook 放工作区**：工作区是用户数据目录，Loomy 可直接改写；运行时单副本 + 只读 loader + 安装覆盖更可控。
- **只读 + 安装覆盖**：Loomy 若改了 loader/适配器，重跑 `install.ps1 -Target loomy` 即恢复；其他 agent 的插件/skill 不受影响。
- **MCP 必须带 `--data-dir`**：否则 MCP 会按进程 cwd 找到 `<LoomyRoot>\.agent-memory`（空库），与 hook 读写的历史库不一致。

## 验证

```powershell
.\adapters\loomy\install.ps1 -Runtime {共享运行时} -Verify
memory stats --data-dir "$HOME\.agent-memory"
memory cache-audit --agent loomy --limit 300
Get-Content "$HOME\.agent-memory\logs\loomy-plugin.log" -Tail 20
```

重启 Loomy 后问一个只有记忆里才有的事实；日志应出现 `loaded cli=true dir=...` 与 `inject id=... chars=...`。

## 与 Loomy 原生记忆的关系

Loomy 自带 memory（`<LoomyRoot>\share\memory`），本适配器不读取、不删除；两套并行。若不想双记忆，请在 Loomy 侧关闭原生记忆。

## 限制

- 只自动召回并写入用户消息，不写工具流水；需要沉淀工具结果时用 MCP `memory_add`。
- 缓存命中率取决于 Loomy 的 provider/model；本包只控制注入位置与预算，用 `cache-audit` 实测。
- Loomy 升级可能重写 `opencode.json`；重跑安装即可恢复 MCP 条目与 loader。
