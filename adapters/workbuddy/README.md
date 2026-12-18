# WorkBuddy 接入说明

## 推荐：`UserPromptSubmit` hook（每轮自动召回 + 自动写入）

```powershell
.\install.ps1 -Target workbuddy
```

写入内容：

1. `~/.workbuddy/settings.json` → `hooks.UserPromptSubmit` 调用 `engine/hook-bridge.mjs --host workbuddy`
2. `~/.workbuddy/skills/agent-local-memory-journal/SKILL.md`
3. 安装日志：`{包目录}\logs\agent-memory.log`（单文件追加，跨进程 `.lock` 互斥，5MB 轮转）

原有 `PreToolUse/PostToolUse` 守卫 hook 会保留，只追加 `UserPromptSubmit`。

**验证**：重启 WorkBuddy，发一句带关键词的话；`{包目录}\logs\agent-memory.log` 应出现 `hook | workbuddy | prompt` 行
（看 `hits/rules/inject/write`），`memory search "关键词"` 能搜到刚写入的内容即生效。

## 干净重装

```powershell
.\uninstall.ps1 -Only workbuddy     # 只清 WorkBuddy，不动 Codex/OpenCode
.\install.ps1 -Target workbuddy     # 重新装
```

卸载只摘掉本插件的 hook，不动原生记忆 `~/.workbuddy/memory/`；需要清空记忆数据再加 `-Purge`。

## 可选：MCP（模型要显式调用 memory_search / memory_add 时）

方式 A：`.\install.ps1 -Target workbuddy -WithMcp`，生成
`~/.workbuddy/plugins/agent-local-memory/.codebuddy-plugin/plugin.json`（stdio）。

方式 B：设置 → MCP / 工具服务器 → 添加本地服务器：命令 `node`，参数 `{包目录}\engine\mcp-server.mjs`。

方式 C：HTTP MCP（多 agent 共用一个进程）：先跑 `{包目录}\start-mcp-http.cmd`，
再添加远程 MCP `http://127.0.0.1:8765/mcp`。

## 兜底：CLI

```powershell
{包目录}\memory.cmd search "关键词"
{包目录}\memory.cmd add "内容" --kind fact
```

## 排查

- 安装/卸载/测试都写同一个文件：`{包目录}\logs\agent-memory.log`
- 日志里 `[ERROR]` 是失败原因；`[VERIFY]` 会回读配置确认 `hook-bridge.mjs` 是否真的写进去
- 还可在 WorkBuddy 里搜索 `agent-memory`，确认 skill 已加载