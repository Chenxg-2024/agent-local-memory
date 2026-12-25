# Loomy 接入（OpenCode V1）：复用共享运行时与历史记忆库
# - 运行时里只保留一份 V1 适配器：<Runtime>\adapters\loomy\
# - Loomy 侧只放一个 loader（转发到运行时），并设为只读
# - MCP 显式 --data-dir <HomeRoot>\.agent-memory，避免读到空库
# - 不写 config.plugin（Loomy 启动会重写），插件走 <cfgDir>\plugins 目录自动加载
# 用法：
#   .\adapters\loomy\install.ps1 -Runtime {共享运行时}
#   .\adapters\loomy\install.ps1 -Runtime {共享运行时} -Uninstall
#   .\adapters\loomy\install.ps1 -Runtime {共享运行时} -Verify
[CmdletBinding()]
param(
  [string]$Runtime = "",
  [string]$SkillFile = "",
  [string]$LoomyRoot = "",
  [string]$HomeRoot = $HOME,
  [switch]$Uninstall,
  [switch]$Verify,
  [switch]$DryRun,
  [switch]$NoLog
)

$ErrorActionPreference = "Stop"
# 1.5.14-fixed r1（D2）：包根 = 本脚本(adapters/loomy)上推两级；供 Edit-Config 解析 $Pkg\tools\loomy-edit-config.mjs
$Pkg = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)

function Say([string]$text) { Write-Host $text }

function Find-LoomyRoots {
  $roots = @()
  if ($LoomyRoot) { return @($LoomyRoot) }
  $base = "C:\Users\Public\Loomy"
  if (Test-Path $base) {
    Get-ChildItem $base -Directory -ErrorAction SilentlyContinue | ForEach-Object {
      if (Test-Path (Join-Path $_.FullName "opencode\opencode.json")) { $roots += $_.FullName }
    }
  }
  foreach ($candidate in @(
      (Join-Path $HomeRoot ".local\share\loomy"),
      (Join-Path $HomeRoot ".config\loomy-opencode"),
      (Join-Path $HomeRoot ".config\loomy")
    )) {
    if (Test-Path (Join-Path $candidate "opencode.json")) { $roots += $candidate }
    if (Test-Path (Join-Path $candidate "opencode\opencode.json")) { $roots += $candidate }
  }
  return @($roots | Select-Object -Unique)
}

function FileUrl([string]$path) {
  return "file:///" + ($path -replace "\\", "/")
}

function Set-ReadOnly([string]$path, [bool]$value) {
  if (-not (Test-Path $path)) { return }
  try {
    $item = Get-Item $path -Force
    $item.IsReadOnly = $value
  } catch {}
}

# sidecar / loader 即配置即命令：除只读属性外，再用 ACL 去掉当前用户的写权限。
# 重装前调用 Unprotect-File 恢复写权限；本机同用户仍可改 ACL，属单机信任模型边界。
function Protect-File([string]$path) {
  if (-not (Test-Path $path)) { return }
  try {
    Set-ReadOnly $path $true
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $path /inheritance:r /grant:r ($me + ':(R)') /grant:r 'SYSTEM:(R)' /grant:r 'Administrators:(R)' 2>&1 | Out-Null
  } catch {}
}

function Unprotect-File([string]$path) {
  if (-not (Test-Path $path)) { return }
  try {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $path /inheritance:e /grant:r ($me + ':(F)') 2>&1 | Out-Null
    Set-ReadOnly $path $false
  } catch {}
}

function Backup-Config([string]$path) {
  $backup = "$path.agent-memory.bak"
  if (Test-Path $backup) {
    try {
      $a = (Get-FileHash $path -Algorithm SHA256).Hash
      $b = (Get-FileHash $backup -Algorithm SHA256).Hash
      if ($a -eq $b) { return $backup }
    } catch {}
  }
  Copy-Item $path $backup -Force
  return $backup
}

function Archive-Path([string]$source, [string]$archiveDir, [string]$name) {
  if (-not (Test-Path $source)) { return }
  Unprotect-File $source
  New-Item -ItemType Directory -Force -Path $archiveDir | Out-Null
  $dest = Join-Path $archiveDir ($name + "-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
  Move-Item $source $dest -Force
}

function Consolidate-Backups([string]$ocDir, [string]$archiveDir) {
  $old = Get-ChildItem $ocDir -Filter 'opencode.json.agent-memory-*.bak' -File -ErrorAction SilentlyContinue
  foreach ($f in $old) {
    Archive-Path $f.FullName (Join-Path $archiveDir "config-backups") "backup"
  }
}

function Edit-Config([string]$configPath, [string]$nodeExe, [string]$mcpServer, [string]$dataDir, [bool]$remove) {
  $helper = Join-Path $Pkg "tools\loomy-edit-config.mjs"
  if (-not (Test-Path $helper)) { throw "缺少 Loomy 配置编辑器: $helper" }
  $node = if ($nodeExe) { $nodeExe } else { (Get-Command node -ErrorAction Stop).Source }
  $removeArg = if ($remove) { "true" } else { "false" }
  & $node $helper $configPath $node $mcpServer $dataDir $removeArg
  if ($LASTEXITCODE -ne 0) { throw "Loomy 配置更新失败（exit=$LASTEXITCODE）" }
}

$roots = Find-LoomyRoots
if (-not $roots.Count) {
  Write-Warning "未找到 Loomy 配置目录。可用 -LoomyRoot 指定（应包含 opencode\opencode.json）。"
  exit 0
}
if (-not $Runtime) {
  if ($Uninstall) { $Runtime = Join-Path $HomeRoot ".config\agent-local-memory\runtime" }
  else { throw "缺少 -Runtime。请先运行包根 install.ps1（会建立/复用共享运行时），再安装 Loomy。" }
}
if (Test-Path $Runtime) {
  $Runtime = (Resolve-Path $Runtime).Path
} else {
  $Runtime = [System.IO.Path]::GetFullPath($Runtime)
}
$nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $Uninstall -and -not $nodeExe) { throw "找不到 node（需要 Node.js 22.5+）" }
$dataDir = Join-Path $HomeRoot ".agent-memory"
$mcpServer = Join-Path $Runtime "engine\mcp-server.mjs"
$runtimeAdapterDir = Join-Path $Runtime "adapters\loomy"
$runtimePlugin = Join-Path $runtimeAdapterDir "agent-memory-loomy.mjs"
$runtimeSidecar = Join-Path $runtimeAdapterDir "agent-memory-loomy.json"
$pluginSrc = Join-Path $PSScriptRoot "plugin\agent-memory-loomy.mjs"

foreach ($root in $roots) {
  $ocDir = Join-Path $root "opencode"
  $cfgDir = Join-Path $ocDir "opencode"
  $configPath = Join-Path $ocDir "opencode.json"
  if (-not (Test-Path $configPath)) { continue }

  $loader = Join-Path $cfgDir "plugins\agent-memory-loomy.js"
  $skillDir = Join-Path $ocDir "skills\agent-local-memory-journal"
  $archiveDir = Join-Path $ocDir "agent-memory-disabled"
  $legacy = @(
    (Join-Path $ocDir "plugin\agent-memory-loomy.mjs"),
    (Join-Path $ocDir "plugin\agent-memory-loomy.json"),
    (Join-Path $ocDir "plugins\agent-memory-loomy.js"),
    (Join-Path $ocDir "plugins\agent-memory-loomy.json"),
    (Join-Path $cfgDir "plugins\agent-memory-loomy.json")
  )

  if ($Verify) {
    $problems = @()
    if (-not (Test-Path $loader)) { $problems += "缺少 loader" }
    if (-not (Test-Path $runtimePlugin)) { $problems += "缺少运行时适配器" }
    if (-not (Test-Path $runtimeSidecar)) { $problems += "缺少 sidecar" }
    if (-not (Test-Path $skillDir)) { $problems += "缺少 skill" }
    $cfg = Get-Content $configPath -Raw | ConvertFrom-Json
    $mcp = $cfg.mcp.PSObject.Properties["agent-memory"]
    if (-not $mcp) { $problems += "MCP 未注册" }
    elseif (($mcp.Value.command -join " ") -notlike "*--data-dir*") { $problems += "MCP 缺 --data-dir" }
    if ($problems.Count) {
      Write-Warning ("Loomy 校验失败: " + ($problems -join "; "))
      exit 1
    }
    Say ("[ok] Loomy 校验通过 -> " + $root)
    continue
  }

  if ($Uninstall) {
    Say ("[loomy] 卸载 -> " + $root)
    if ($DryRun) { Say ("[dry ] 恢复配置、归档 loader/skill -> " + $ocDir); continue }
    Backup-Config $configPath | Out-Null
    Edit-Config $configPath "" "" "" $true
    Archive-Path $loader $archiveDir "loader"
    Archive-Path $skillDir $archiveDir "skill"
    foreach ($p in $legacy) { Archive-Path $p $archiveDir "legacy" }
    Consolidate-Backups $ocDir $archiveDir
    Say ("[ok] 已移除 Loomy 接入（配置已备份，文件归档到 " + $archiveDir + "）")
    continue
  }

  if (-not (Test-Path $pluginSrc)) { throw ("找不到适配器源: " + $pluginSrc) }
  Say ("[loomy] 安装 -> " + $root)
  if ($DryRun) {
    Say ("[dry ] 运行时适配器 -> " + $runtimePlugin)
    Say ("[dry ] loader -> " + $loader)
    Say ("[dry ] MCP --data-dir -> " + $dataDir)
    Say ("[dry ] skill -> " + $skillDir)
    continue
  }

  # 1) 运行时内只保留一份 V1 适配器 + sidecar
  New-Item -ItemType Directory -Force -Path $runtimeAdapterDir | Out-Null
  Unprotect-File $runtimePlugin
  Unprotect-File $runtimeSidecar
  # 实现只放 plugin/；根入口必须是转发垫片，避免“安装器归一后又被适配器写回完整实现”。
  $pluginDir = Join-Path $runtimeAdapterDir "plugin"
  New-Item -ItemType Directory -Force -Path $pluginDir | Out-Null
  Copy-Item $pluginSrc (Join-Path $pluginDir "agent-memory-loomy.mjs") -Force
  $shim = "// 兼容入口：实现只在 ./plugin/agent-memory-loomy.mjs`r`nexport { default } from `"./plugin/agent-memory-loomy.mjs`";`r`n"
  [IO.File]::WriteAllText($runtimePlugin, $shim, (New-Object Text.UTF8Encoding($false)))
  $side = [pscustomobject]@{
    cli     = (Join-Path $Runtime "engine\cli.mjs")
    dataDir = $dataDir
    node    = $nodeExe
    agent   = "loomy"
    managed = $true
  } | ConvertTo-Json
  # 1.5.14-fixed r2：统一 UTF-8 无 BOM。
  [IO.File]::WriteAllText($runtimeSidecar, $side, (New-Object Text.UTF8Encoding($false)))

  # 2) Loomy 侧只放 loader，转发到运行时适配器（不复制实现，避免分叉）
  $loaderText = @"
// managed by agent-memory installer; do not edit.
// 实际实现：$runtimePlugin
import plugin from "$(FileUrl $runtimePlugin)";
export default plugin;
"@
  New-Item -ItemType Directory -Force -Path (Split-Path $loader -Parent) | Out-Null
  Unprotect-File $loader
  [IO.File]::WriteAllText($loader, $loaderText, (New-Object Text.UTF8Encoding($false)))

  # 3) 清理错误位置的旧副本（含其他 agent 手工改过的版本）
  foreach ($p in $legacy) { Archive-Path $p $archiveDir "legacy" }
  Consolidate-Backups $ocDir $archiveDir

  # 4) 配置：清掉 plugin 数组里的 agent-memory 条目，只保留 MCP（带 --data-dir）
  $backup = Backup-Config $configPath
  Say ("[ok ] 配置备份 -> " + $backup)
  Edit-Config $configPath $nodeExe $mcpServer $dataDir $false
  Say "[ok ] MCP 已指向历史库: $dataDir"

  # 5) Loomy 专用 skill（不修改其他宿主的 skill）
  $skillSrc = if ($SkillFile -and (Test-Path $SkillFile)) { $SkillFile } else { Join-Path $Runtime "skills\agent-local-memory-journal\SKILL.md" }
  if (Test-Path $skillSrc) {
    New-Item -ItemType Directory -Force -Path $skillDir | Out-Null
    $text = [IO.File]::ReadAllText($skillSrc, [Text.Encoding]::UTF8)
    $text = $text.Replace("{包目录}", $Runtime)
    $enc = New-Object System.Text.UTF8Encoding($false)
    [IO.File]::WriteAllText((Join-Path $skillDir "SKILL.md"), $text, $enc)
    Say ("[ok ] skill -> " + $skillDir)
  } else {
    Write-Warning ("找不到 skill 源: " + $skillSrc)
  }

  # 6) Loomy 的 cache profile（按 agent，不影响其他 agent）
  try {
    & (Join-Path $Runtime "memory.cmd") tune --apply --if-empty --profile cache --agent loomy --data-dir $dataDir | Out-Null
    Say "[ok ] 参数：cache profile（仅 loomy，已有覆盖时跳过）"
  } catch {
    Write-Warning ("Loomy 参数初始化失败（不影响接入）: " + $_.Exception.Message)
  }

  # 7) 只读保护：防止 Loomy 改写 loader / 适配器；安装时自动解锁覆盖
  Protect-File $runtimePlugin
  Protect-File $runtimeSidecar
  Protect-File $loader
  Say "[ok ] loader / 适配器 / sidecar 已锁定（只读 + ACL；重跑安装会自动解锁更新）"
}

Say ""
Say "验证：重启 Loomy 后，问一个只有记忆里才有的事实；"
Say "      插件日志：$dataDir\logs\loomy-plugin.log"
Say "      校验：.\adapters\loomy\install.ps1 -Runtime {共享运行时} -Verify"
Say "注意：Loomy 自带 memory 与本接入并行；本安装器不修改其他宿主的插件/skill。"
