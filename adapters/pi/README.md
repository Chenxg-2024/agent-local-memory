# Pi 适配（实测 1.6.0）

环境：Windows，`pi` 1.6.0（全局 npm 目录以 `npm root -g` 为准），用户资源目录 `~/.pi/agent/`。

Pi 的三种扩展点：

| 方式 | 用途 | 是否实测 |
|---|---|---|
| skill | 告诉模型何时 recall / write | ✅ 已发现 |
| MCP（stdio / HTTP） | 把 7 个 memory 工具暴露给模型 | ✅ 已连接 |
| extension（TypeScript） | 自动注入、自动写入、自定义命令 | ✅ 已加载（`memory-stats`） |

---

## 0. 一键安装（推荐）

Windows：

```powershell
.\install.ps1 -Target pi
# 或直接：.\adapters\pi\install.ps1
```

Linux / macOS：

```sh
sh adapters/pi/install.sh
```

脚本会把 `engine/`、`models/`、`node_modules/` 复制到共享运行时（有 OpenCode 时复用 `~/.config/opencode/plugins/agent-local-memory/`，否则 `~/.config/agent-local-memory/runtime/`），再装 skill、写 extension 和 `mcp.json`，并生成便携入口 `~/.agent-memory/bin/`。`-DryRun` / `--dry-run` 只看计划。装完后包目录可删除。
装完后包目录可移走/删除，Pi 仍可用。extension 拥有完整系统权限；只从可信来源安装。

---

## 1. 安装 skill

把 `skills/agent-local-memory-journal/` 复制到：

```
~/.pi/agent/skills/agent-local-memory-journal/SKILL.md
```

Pi 递归扫描 `SKILL.md`；用户级目录是 `~/.pi/agent/skills/`，项目级可用 `.pi/skills/`、`.agents/skills/`。

验证（不需要模型）：

```sh
pi --mode rpc --no-session
# 输入 {"type":"get_commands"}
```

应看到：

```
skill:agent-local-memory-journal | user | ...\agent-local-memory-journal\SKILL.md
```

注意：Pi 对同名 skill 只保留**最先发现**的一个；因此本地 skill 用 `agent-local-memory-journal`，不要用注册表里常见的 `agent-memory` / `agent-local-memory`。

---

## 2. 接入 MCP（stdio，推荐）

```sh
pi mcp add agent-local-memory -- node "~/.config/opencode/plugins/agent-local-memory/engine/mcp-server.mjs" --agent pi --data-dir "$HOME/.agent-memory" --project "{项目目录}"
pi mcp list
```

`--data-dir` 必须显式钉住（默认 `~/.agent-memory`）：否则 MCP 会按进程 cwd 解析数据目录，可能读到空库。`--agent pi` 让来源统计与 cache 归因记到 Pi 名下。

实测输出：

```
agent-local-memory: connected, 7 tools (codemode, global)
  node ...\engine\mcp-server.mjs --agent pi --data-dir %USERPROFILE%\.agent-memory --project {项目目录}
  tools: memory_search, memory_add, memory_list, memory_forget, memory_stats, memory_config, memory_digest
```

`pi mcp add` 会写 `~/.pi/agent/mcp.json`。`--project` 决定项目隔离的键；多项目共用时按项目分别注册，或在工具参数里传 `projectDir`。项目键按项目根目录计算（向上查找 `.git` / `package.json` / `AGENTS.md` 等标记），无标记时精确目录即项目；建议长期项目在根目录放 `AGENTS.md`。

---

## 3. 接入 MCP（HTTP，多客户端共用）

先启动服务（默认只绑本机）：

```sh
node "{包目录}\engine\mcp-http.mjs" --port 8766 --project "{项目目录}" --require-token
```

再注册：

```sh
pi mcp add agent-local-memory --url http://127.0.0.1:8766/mcp --header "Authorization=Bearer {token}"
pi mcp list
```

实测：

- 带正确令牌：`connected, 7 tools`
- 不带令牌：`needs sign-in`（服务端返回 401，Pi 按 OAuth 流程提示登录）

令牌文件在 `~/.agent-memory/http.token`，也可用 `--token {值}` 临时指定。

---

## 4. 当前限制

- 本机 Pi 已配置 `opencode-go` 并完成 5 轮 provider 缓存测试（98.23%）。
- extension 已实现 `before_agent_start` 自动召回（≤2 条/1500 字符）与 `agent_end` 自动写入用户消息；`AUTO_WRITE` 可在文件顶部改成 `false`。
- 自动写入依赖 CLI 的脱敏（默认 balanced），不会把高置信密钥落库。
- 若 Pi 升级后扩展 API 变化，先看 `pi --mode rpc` 的 `get_commands` 是否还能看到 `memory-stats`。

---

## 5. 卸载

```sh
pi mcp remove agent-local-memory
```

skill 目录直接删除 `~/.pi/agent/skills/agent-local-memory-journal/` 即可。
extension 删除 `~/.pi/agent/extensions/agent-memory.ts`（以及 `.bak`）。