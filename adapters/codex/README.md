# Codex 适配（hook 优先）

目标：不依赖模型主动调 MCP，Codex 每个用户回合都自动召回并写入。

## 一键安装

```powershell
.\install.ps1 -Target codex
```

写入：

1. `~/.codex/hooks.json` → `UserPromptSubmit` 调 `engine/hook-bridge.mjs`
2. `~/.codex/AGENTS.md` → 记忆规则（hook 已注入，不要每轮主动 search）
3. `~/.codex/skills/agent-local-memory-journal/SKILL.md`
4. 不写 MCP；需要显式工具时加 `-WithMcp`

## 首次信任

Codex 会要求信任 hook。交互式确认一次；headless 用：

```powershell
codex exec --skip-git-repo-check --dangerously-bypass-hook-trust "你的问题"
```

## 验证

```powershell
codex exec --skip-git-repo-check --dangerously-bypass-hook-trust "根据记忆回答：..."
```

应出现：

```text
hook: UserPromptSubmit Completed
```

且不应出现 `mcp:` 工具调用（默认未装 MCP）。

## 回滚

- `~/.codex/hooks.json.bak-agent-local-memory`
- `~/.codex/AGENTS.md.bak-agent-local-memory`（如安装器追加过）
- `config.toml.bak_agent-local-memory`（如果之前手动改过模型/记忆配置）

删除 `~/.codex/skills/agent-local-memory-journal/` 可移除 skill。