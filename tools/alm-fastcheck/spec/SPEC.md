# alm-fastcheck

alm-fastcheck 是本机 Rust 多线程回归/自检/一致性/版本修正工具，单二进制，纯 std + Windows FFI，不写宿主配置、不写真实记忆库、不写仓库根。

## Inputs

- `--root <repo>` 仓库根（默认当前目录）；`--runtime <dir>` 已安装运行时；`--cache-dir <dir>` 缓存目录覆盖。
- 子命令：
  - `inventory [--out f] [--rules-out f]`：解析 `tests/run-all.mjs` LOCAL，输出测试副作用清单（name/file/command/timeoutMs/memoryMb/mode/exclusive/usesFixedPort/realData/isolation）和三级规则清单。
  - `selfcheck [--json]`：版本、skills frontmatter、docs/README 当前版本行、测试数、台账 md/json 行数、progress 存在、runtime 存在。
  - `consistency [--runtime dir] [--no-cache] [--cache-dir dir] [--json]`：一级当前版本字段（package/skills/README）、台账行数；给 `--runtime` 时逐项比较关键源码/docs/安装脚本/skills 副本 SHA-256（local-memory.ts 归一化 PLUGIN_BUILD）。
  - `regress [--only a,b] [--threads N] [--json] [--job-object]`：多线程运行 Node 测试（默认线程 min(cpu,8)），每测试独立 data/logs（仓库 `.test-sandbox/fastcheck-run-*`）与系统 temp 的 TEMP/TMP/TMPDIR；stdout/stderr 文件重定向；超时时 taskkill /T 有界执行并直接终止子进程；并行超时串行重试一次；`--job-object` 可选启用 Job Object（CREATE_SUSPENDED→Assign→NtResumeProcess，默认关闭避免 Windows 嵌套 Job 偶发退出挂起）；PASS/FAIL/SKIP(77) 汇总，写 sandbox 与 manifest。
  - `fix [--apply --expect-files N]`：默认 dry-run；白名单=package.json version、skills/*/SKILL.md frontmatter version、docs/README.md 标题与“当前版本”行；禁止改 CHANGELOG 历史段/台账/进度/已签文档；备份+journal+锁+done 标记，失败自动回滚，写后复检一级一致性。
  - `clean --manifest <file> [--apply] [--allow-backups]`：仅清理清单内且位于自有临时根（`~/.agent-memory/tmp/alm-fastcheck*`、`fastcheck-cache-*`、系统 temp `alm-fastcheck*`）的条目；默认拒绝删除 fix 备份（refused-backup）；越界拒绝。
  - `bench [--iterations N] [--cold-iterations N] [--cache-dir dir] [--out f]`：D 指标（selfcheck+consistency 热缓存，health 排除单列）与冷全量指标输出 JSON；`--out` 写报告文件。
  - `selftest`：NIST SHA-256 向量校验。

## Outputs

- JSON/人类可读输出；退出码 0 成功、1 校验/运行失败、2 参数/IO 错误。
- 缓存：`~/.agent-memory/tmp/fastcheck-cache-<repoHash>/hash-cache.tsv`，首行版本头；`--no-cache` 不读不写；损坏或版本变化自动重建；单写者锁。
- `fix --apply` 备份目录位于统一临时根 `alm-fastcheck/backup-*`（ops.json、done/rolled-back 标记）。
- `regress` 沙箱位于系统 temp `alm-fastcheck/run-*`，每测 data/logs/tmp 与输出日志。

## Errors

- 缺参数/未知子命令/expect-files 不匹配：退出码 2。
- fix 写失败自动回滚并退出 1；consistency 失败自动回滚；锁占用返回 fix-locked（2）。
- clean 遇到越界或受保护备份：refused/refused-backup 并退出 1，不删除。

## Out of scope

- 不自动重打包/安装；不改宿主配置/真实记忆库；不替代人工确认期望值；二进制不入公开 Git/Release。

## Open questions

- [x] 分层基准口径：A 冷全量如实报告；B 增量给出绝对毫秒并披露跳过；C 行为回归结果一致且墙钟正收益（用户 2026-12-20 修订：不要求 10x、不允许退化、持续优化）；D 无改动热缓存 ≤200ms（不含健康检查）。
- [x] Batch 6 门禁切换与最终清理：已获用户授权；受全量等价/治理检查结果约束。
