# Hermes 适配（拷贝式安装，不依赖 SSH）

适用两种情况：

1. 能 SSH 到 Hermes 宿主机（可用系统文件传输工具把包送过去）；
2. 不能 SSH，但能把 zip 拷进宿主机（U 盘、共享目录、面板上传、容器管理工具的复制功能均可）。

安装脚本只在**Hermes 所在机器/容器内部**执行，不需要远程登录能力。

---

## 1. 为什么 bank 不能写死

`hermes_memory` 只是当前这台机器的 Hindsight bank 名。不同宿主、不同项目、不同仓库可能使用不同 bank，例如 `hermes_work`、`repo_x`。规则：

| 情况 | 行为 |
|---|---|
| 传入 `--bank {id}` | 精确匹配；也接受唯一前缀（`hermes` → `hermes_memory`） |
| 不传 `--bank`，只有 1 个 bank | 打印该 bank 并要求确认；加 `--bank {id}` 或 `--yes` 后继续 |
| 不传 `--bank`，多个 bank | **不猜**，列出候选并退出，要求重新运行并指定 |
| 指定了不存在的 bank | 列出全部候选并退出 |
| 只想看有哪些 bank | `--list-banks`，不写任何数据 |

Hindsight 地址同样不写死：

1. 优先 `--hindsight-url {url}`；
2. 否则读取本机 Hermes 配置（见下表）；
3. 都找不到时，显式 `--source hindsight` 会报错并给出用法；`--source all` 会跳过 Hindsight，继续导入其他来源。

| 探测位置 | 读取字段 |
|---|---|
| `{hermes-home}/hindsight/config.json` | `api_url` / `bank_id` |
| `{hermes-home}/plugins/hindsight/config.json` | `api_url` / `bank_id` |
| `{hermes-home}/config.yaml` 的 `memory.hindsight` | `url` / `bank_id` |
| `/opt/data/hindsight/config.json` | 同上（容器常见） |

`{hermes-home}` 由 `--hermes-home` 指定；不指定时按 `/opt/data`（存在 `skills/`）→ `$HOME/.hermes` 顺序探测。

---

## 2. 拷贝与安装

### 2.1 包已在宿主机上

```sh
unzip agent-memory-1.3.0-cross-agent.zip -d /opt/agent-memory
cd /opt/agent-memory/agent-memory-cross
sh adapters/hermes/install.sh --hermes-home /opt/data
```

### 2.2 包在容器外，Hermes 在容器内

1. 用容器管理工具把 zip 放进容器（例如面板上传、绑定目录、或宿主机的容器文件复制功能）；
2. 在容器内执行：

```sh
cd /tmp
unzip -q agent-memory-1.3.0-cross-agent.zip -d /tmp/am
sh /tmp/am/agent-memory-cross/adapters/hermes/install.sh --hermes-home /opt/data
```

### 2.3 用 SSH 传输（可选）

把 zip 放到宿主机任意目录，再用宿主机到容器的文件复制功能送进容器；或者直接把绑定目录映射进容器，在宿主机解压后让容器内脚本指向该目录。安装脚本本身不依赖任何远程命令。

安装脚本是幂等的：重复执行只会覆盖程序文件，数据目录 `{target}/data` 不受影响。

安装后布局：

```
{hermes-home}/agent-memory/
├── engine/            引擎与 MCP
├── models/            可选，向量模型
├── package.json
├── data/              记忆数据（journal + 快照 + 备份）
└── memory             包装器（固定项目目录与数据目录）
{hermes-home}/skills/{category}/agent-local-memory-journal/SKILL.md
```

---

## 3. 首次迁移 Hindsight

```sh
# 1) 看有哪些 bank，不写数据
{hermes-home}/agent-memory/memory import --source hindsight --list-banks

# 2) 用户确认 bank 后先 dry-run
{hermes-home}/agent-memory/memory import --source hindsight --bank {id} --dry-run

# 3) 正式导入
{hermes-home}/agent-memory/memory import --source hindsight --bank {id}
```

输出会给出采集数、写入数、重复数、范围过滤数。重复执行不会膨胀（按文本去重）。

导入大库时引擎会自动扩容窗口，避免 2000 条上限在导入过程中淘汰旧条目。

---

## 4. 让 Hermes 真正用上这份记忆

两条通道，任选或同时：

**A. skill（零配置，推荐先做）**

安装脚本已经把 `SKILL.md` 放进 Hermes 的 skills 目录，`hermes skills list` 应能看到 `agent-local-memory-journal`。skill 里写明了何时 recall、何时 write。

**B. MCP（工具化）**

```sh
hermes mcp add agent-memory --command node \
  --args {target}/engine/mcp-server.mjs --project "$PWD" --data-dir {target}/data
```

注册后 Hermes 工具列表会出现 `memory_search / memory_add / memory_list / memory_stats` 等。

HTTP 模式（多客户端共用一份内存，默认只绑本机）：

```sh
node {target}/engine/mcp-http.mjs --port 8765 --project "$PWD" --data-dir {target}/data --require-token
```

安全默认：拒绝非本机 `Host`（防 DNS rebinding）、拒绝非本机 `Origin`（防网页跨域读写）；加 `--require-token` 后要求 `Authorization: Bearer {token}`，令牌生成在 `{data}/http.token`。

---

## 5. 验证清单

```sh
{target}/memory stats
{target}/memory doctor
{target}/memory backup --list
{target}/memory import --source hindsight --list-banks
hermes skills list | grep agent-memory
```

全部通过后再导入真实数据。

### 5.1 向量召回（可选）

Linux/macOS 默认没有 `onnxruntime-node`，`stats` 会显示 `向量 = off`，此时仍可正常使用关键词检索。需要语义召回时，在目标机执行一次：

```sh
cd {target}
npm install onnxruntime-node
```

模型文件由安装包内的 `models/` 提供（安装脚本会一起复制）；安装完成后重新运行 `memory stats` 应显示 `向量 = ready`。

---

## 6. 卸载

安装脚本不自动删除任何东西。卸载时按顺序手动处理：

1. 从 Hermes 配置移除 MCP 条目（`hermes mcp remove agent-local-memory`）；
2. 删除 `{hermes-home}/skills/{category}/agent-local-memory-journal/`；
3. 需要保留记忆就备份 `{target}/data`，否则删除 `{target}/`。

删除前先跑 `memory backup`，并把 `{target}/data/backups` 复制到安全位置。