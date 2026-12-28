# alm-fastcheck（Rust 回归/自检/一致性/版本更正工具）

> 内部工具说明；二进制与源码不进公开 Git/Release。实现依据：`docs/1.5.13-回归与自检Rust多线程提速方案-融合终稿v1.0.md`（双签 A-0610/A-0611）。

## 构建与运行

- 工具链：rustc/cargo 1.100.1（edition 2024，零第三方 crate，纯 std + Windows FFI）。
- 构建：`cd tools/alm-fastcheck && cargo build --release`；将 `target/release/alm-fastcheck.exe` 复制为 `tools/alm-fastcheck/alm-fastcheck.exe`。
- 冒烟自检：`tools/alm-fastcheck/alm-fastcheck.exe selftest`（NIST SHA-256 向量）。
- 测试：`node tests/alm-fastcheck.mjs`（18 项 PASS，覆盖 selftest/inventory/selfcheck/consistency/fix/clean/bench/regress）。

## 子命令

| 命令 | 作用 |
|---|---|
| `inventory [--out f] [--rules-out f]` | 解析 `tests/run-all.mjs` LOCAL 生成测试副作用清单（命令/超时/独占/端口/隔离）与三级一致性规则清单 |
| `selfcheck [--json]` | 版本、skills frontmatter、README 当前版本行、测试数、台账 md/json 行数、progress 存在性 |
| `consistency [--runtime dir] [--no-cache] [--cache-dir dir] [--json]` | 一级当前版本字段（package/skills/README）、台账行数、二级文件哈希（运行时/文档/安装脚本/关键源码/skills 副本） |
| `regress [--only a,b] [--threads N] [--json] [--job-object]` | 多线程回归（默认线程=min(cpu,8)）：每测试独立 data/logs（仓库 `.test-sandbox/fastcheck-run-*`）与 TEMP/TMP/TMPDIR（系统 temp per-test）、stdout/stderr 文件重定向、超时 taskkill 有界+直接终止子进程、并行超时→串行重试一次、PASS/FAIL/SKIP(77) 汇总；默认不启用 Job Object（本机嵌套 Job 观察到随机退出挂起；`--job-object` 可显式启用，CREATE_SUSPENDED→Assign→Resume） |
| `fix [--apply --expect-files N]` | 默认 dry-run；只改白名单当前版本字段（package.json version、skills frontmatter version、docs/README.md 标题与当前版本行）；写前备份+journal+锁，失败回滚，成功后 `done` 标记 |
| `clean --manifest f [--apply] [--allow-backups]` | 只删清单内位于自有临时根（`~/.agent-memory/tmp/alm-fastcheck*`、`fastcheck-cache-*`、系统 temp `alm-fastcheck*`）的条目；默认保护 fix 备份（`refused-backup`） |
| `bench [--iterations N] [--cold-iterations N] [--cache-dir dir] [--out f]` | D 类无改动热缓存（selfcheck+consistency，健康检查排除单列）+ 冷全量 A 指标 JSON |
| `selftest` | SHA-256 FIPS 180-4 向量校验 |

## 缓存与安全

- 缓存目录：`~/.agent-memory/tmp/fastcheck-cache-<repoHash>/hash-cache.tsv`（`--cache-dir` 可覆盖）；文件头 `#alm-fastcheck-cache-v1 tool=1.0.0 ruleset=fastcheck-rules-1`；损坏/版本变自动重建；键 = repoId + 相对路径 + size + mtime_ns；值 = sha256 + toolVersion + rulesetVersion；`writer.lock` 单写者。
- 门禁/发布使用 `--no-cache` 或 `consistency --no-cache`。
- 缓存/备份位于统一临时根；测试沙箱在系统 temp（避免项目根/点目录过滤误判）；不写宿主配置、真实记忆库、项目根；`clean` 拒绝越界路径。

## 实测基准（2026-12-20，本机 Ryzen 5 5600U 6C/12T 16GB，Windows）

- D 无改动（不含健康）：`bench --iterations 20 --cold-iterations 5` 热缓存 selfcheck median 2.841ms / consistency 2.802ms / 合计 median 5.664ms，**≤200ms 达标**（`docs/reviews/1.5.13-r2/fastcheck-bench-d.json`）。
- A 冷全量：冷 selfcheck median 2.784ms / consistency 2.822ms；旧脚本（selfcheck-package/check-consistency/check-progress/check-doc-numbers/full-consistency）单项中位 64–154ms，如实报告约 90x 量级，不设 1000x。
- B 增量：临时 runtime 副本改 1 文件后 consistency 3 次 41.0/22.2/23.2ms（含进程启动）；对照旧 `full-consistency` 135ms 约 4.7–5.8x；对照旧全量回归基线 124,770ms 约 5,000x（主要来自跳过，仅作参考，不替换可比口径）。
- C 行为回归全量：新旧逐项一致（173/173）且墙钟正收益，机器波动下旧 92.1–116.5s、新 114.7s；未达 10x。用户 2026-12-20 明确口径修订：**不要求 10x，有正收益即可、不允许退化、持续优化**；实施继续补充并行超时串行重试与调度优化。完整 5 轮结果见验收报告。

## 门禁入口（Batch 6）

- `node tools/alm-fastcheck/gate.mjs [--only a,b] [--threads N|--concurrency N] [--json] [--legacy] [--exe path]`
- 默认找到 `alm-fastcheck.exe` 时走 Rust `regress`；二进制缺失或 `--legacy`/仅旧 runner 支持的参数时自动回退旧 `tests/run-all.mjs` 并打印回退说明（不伪造 PASS）。旧入口 `tests/run-all.mjs` 原样保留。

## 文档

- 规格：`spec/SPEC.md`
- 验收报告：`docs/1.5.13-fastcheck-基准与验收报告.md`
- 证据：`docs/reviews/1.5.13-r2/fastcheck-bench-d.json`、`fastcheck-acceptance.json`
