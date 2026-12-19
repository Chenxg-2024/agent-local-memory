# agent-memory 卸载（只删安装器写入的内容，不动你的项目数据）
# 用法：
#   .\uninstall.ps1                     # 移除全部宿主
#   .\uninstall.ps1 -Only workbuddy     # 只移除 WorkBuddy（推荐：先清干净再重装）
#   .\uninstall.ps1 -Only workbuddy -Purge   # 同时删除记忆数据 ~/.agent-memory（不可恢复）
# 参数：
#   -Only all|workbuddy|codex|opencode|hermes
#   -HomeRoot  默认 $HOME（测试时可指向临时目录）
#   -LogDir    卸载日志目录（默认 {包目录}\logs）
#   -NoLog     不写日志
[CmdletBinding()]
param(
  [switch]$Purge,
  [ValidateSet("all", "workbuddy", "codex", "opencode", "hermes", "pi", "loomy")]
  [string]$Only = "all",
  [string]$HomeRoot = $HOME,
  # 卸载时保留共享运行时（只摘接入配置）
  [switch]$KeepRuntime,
  # 只处理指定 Loomy 配置目录（测试或多实例）
  [string]$LoomyRoot = "",
  [string]$LogDir = "",
  [switch]$NoLog
)

$ErrorActionPreference = "Stop"
$Pkg = $PSScriptRoot
# 1.5.0：卸载脚本在仓库 scripts/，包根在 programfiles/agent-memory-cross。
if ((Split-Path $Pkg -Leaf) -eq "scripts") {
  $candidate = Join-Path (Split-Path $Pkg -Parent) "programfiles\agent-memory-cross"
  if (Test-Path (Join-Path $candidate "package.json")) { $Pkg = $candidate }
}
$HomeDir = $HomeRoot
$Stamp = Get-Date -Format "yyyyMMdd-HHmmss"
$script:LogPath = ""
$script:LogLock = ""
$script:RunId = ""
$script:Category = "uninstall"
$script:HostName = $Only
$script:OkCount = 0
$script:WarnCount = 0

function New-RunId([string]$prefix) {
  $p = Get-Random -Minimum 0 -Maximum 16777215
  return $prefix + "-" + (Get-Date -Format "yyyyMMdd-HHmmss") + "-" + ("{0:x6}" -f $p)
}

function Format-LogField([string]$value, [int]$max) {
  if ($null -eq $value) { return "-" }
  $s = ($value -replace "[\r\n]+", " / ") -replace "\|", "/"
  if ($s.Length -gt $max) { $s = $s.Substring(0, $max) }
  if ($s.Trim().Length -eq 0) { return "-" }
  return $s
}

function Write-Log([string]$level, [string]$action, [string]$detail, [string]$extra) {
  if (-not $script:LogPath) { return }
  $line = @(
    (Get-Date).ToString("yyyy-MM-ddTHH:mm:ss.fffzzz"),
    $level.ToUpper().PadRight(7),
    (Format-LogField $script:Category 40),
    (Format-LogField $script:RunId 60),
    (Format-LogField $script:HostName 40),
    $PID,
    (Format-LogField $action 60),
    (Format-LogField $detail 800),
    (Format-LogField $extra 1200)
  ) -join " | "
  $acquired = $false
  try {
    for ($i = 0; $i -lt 400; $i++) {
      try {
        $fs = [IO.File]::Open($script:LogLock, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $fs.Close()
        $acquired = $true
        break
      } catch {
        Start-Sleep -Milliseconds 10
        try {
          $li = Get-Item $script:LogLock -ErrorAction Stop
          if ($li.LastWriteTime -lt (Get-Date).AddSeconds(-10)) { [IO.File]::Delete($script:LogLock) }
        } catch {}
      }
    }
  } catch {}
  try {
    try {
      if ((Test-Path $script:LogPath) -and ((Get-Item $script:LogPath).Length -gt 5MB)) {
        [IO.File]::Copy($script:LogPath, ($script:LogPath + ".1"), $true)
        [IO.File]::Delete($script:LogPath)
      }
    } catch {}
    $enc = New-Object System.Text.UTF8Encoding($false)
    for ($k = 0; $k -lt 20; $k++) {
      try {
        [IO.File]::AppendAllText($script:LogPath, $line + "`r`n", $enc)
        break
      } catch {
        Start-Sleep -Milliseconds 10
      }
    }
  } finally {
    if ($acquired) { try { [IO.File]::Delete($script:LogLock) } catch {} }
  }
}

function Start-UninstallLog {
  if ($NoLog) { return }
  try {
    $root = if ($LogDir) { $LogDir } else { Join-Path $Pkg "logs" }
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    $script:LogPath = Join-Path $root "agent-memory.log"
    $script:LogLock = $script:LogPath + ".lock"
    $script:RunId = New-RunId ("uninstall-" + $Only)
    Write-Log "INFO" "run.start" ("only=" + $Only + " purge=" + [bool]$Purge + " home=" + $HomeDir + " ps=" + $PSVersionTable.PSVersion.ToString()) ("pkg=" + $Pkg)
  } catch {
    $script:LogPath = ""
    Write-Host ("[warn] 无法写卸载日志: " + $_.Exception.Message)
  }
}

function Write-Ok([string]$text) { $script:OkCount++; Write-Host ("[ ok ] " + $text); Write-Log "SUCCESS" "apply" $text "" }
function Write-Warn([string]$text) { $script:WarnCount++; Write-Host ("[warn] " + $text); Write-Log "WARN" "warn" $text "" }
function Write-Step([string]$text) { Write-Host ("[step] " + $text); Write-Log "INFO" "step" $text "" }

function Remove-Dir([string]$path) {
  if (Test-Path $path) {
    # Loomy loader/sidecar 是只读 + ACL 保护，删除前先恢复写权限（与安装器对称）。
    try {
      $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
      & icacls $path /inheritance:e /grant:r ($me + ':(F)') /T /C /Q 2>&1 | Out-Null
      Get-ChildItem $path -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
        try { $_.IsReadOnly = $false } catch {}
      }
    } catch {}
    [System.IO.Directory]::Delete($path, $true)
    Write-Ok ("已移除 " + $path)
  } else {
    Write-Log "DEBUG" "skip" ("不存在 " + $path) ""
  }
}

# 从 JSON 配置里只摘掉本插件的 UserPromptSubmit hook，其他 hook 原样保留。
function Remove-PromptHook([string]$path, [string]$hostName) {
  if (-not (Test-Path $path)) { Write-Warn ($hostName + " 配置不存在: " + $path); return }
  $raw = Get-Content $path -Raw
  if ($raw -notmatch "hook-bridge\.mjs") { Write-Ok ($hostName + " 无本插件 hook，跳过"); return }
  Copy-Item $path ($path + ".bak-agent-local-memory-remove-" + $Stamp) -Force
  $j = $raw | ConvertFrom-Json
  if (-not $j.PSObject.Properties["hooks"]) { Write-Ok ($hostName + " 无 hooks 段，跳过"); return }
  if (-not $j.hooks.PSObject.Properties["UserPromptSubmit"]) { Write-Ok ($hostName + " 无 UserPromptSubmit，跳过"); return }
  $groups = @($j.hooks.UserPromptSubmit)
  $kept = @()
  $dropped = 0
  foreach ($g in $groups) {
    $hooks = @($g.hooks | Where-Object { $_ -and ($_.command -notlike "*hook-bridge.mjs*") })
    $dropped += (@($g.hooks).Count - $hooks.Count)
    if ($hooks.Count -gt 0) {
      $g.hooks = $hooks
      $kept += $g
    }
  }
  if ($kept.Count -gt 0) {
    $j.hooks | Add-Member -NotePropertyName UserPromptSubmit -NotePropertyValue @($kept) -Force
  } else {
    $j.hooks.PSObject.Properties.Remove("UserPromptSubmit")
  }
  $j | ConvertTo-Json -Depth 100 | Set-Content $path -Encoding UTF8
  Write-Ok ($hostName + " hook 已移除（" + $dropped + " 条；备份 " + (Split-Path $path -Leaf) + ".bak-agent-local-memory-remove-" + $Stamp + "）")
}

# Codex AGENTS.md：只删掉安装器追加的规则段
function Remove-CodexAgentsBlock([string]$path) {
  if (-not (Test-Path $path)) { return }
  $raw = Get-Content $path -Raw
  if ($raw -notmatch "agent-local-memory") { return }
  Copy-Item $path ($path + ".bak-agent-local-memory-remove-" + $Stamp) -Force
  $lines = (Get-Content $path)
  $out = @()
  $skipping = $false
  foreach ($line in $lines) {
    if ($line -match "^# 全局记忆规则（agent-local-memory）") { $skipping = $true; continue }
    if ($skipping) {
      if ($line -match "^\s*$" -and $out.Count -gt 0 -and $out[-1] -match "^\s*$") { continue }
      if ($line -match "^\s*$") { continue }
      if ($line -match "^- |^# ") { continue }
      $skipping = $false
    }
    $out += $line
  }
  Set-Content -Path $path -Value ($out -join "`r`n") -Encoding UTF8
  Write-Ok ("Codex AGENTS.md 规则段已移除: " + $path)
}

Start-UninstallLog
Write-Host "=== agent-memory 卸载 ==="
Write-Host ("包目录: " + $Pkg)
Write-Host ("范围:   " + $Only)
if ($script:LogPath) { Write-Host ("日志:   " + $script:LogPath) }

trap {
  Write-Host ""
  Write-Host ("[fail] " + $_.Exception.Message) -ForegroundColor Red
  Write-Log "ERROR" "fail" $_.Exception.Message ($_.ScriptStackTrace)
  Write-Log "ERROR" "summary" ("ok=" + $script:OkCount + " warn=" + $script:WarnCount + " err=1") ""
  if ($script:LogPath) { Write-Host ("日志: " + $script:LogPath) }
  exit 1
}

$doWb = ($Only -eq "all" -or $Only -eq "workbuddy")
$doCodex = ($Only -eq "all" -or $Only -eq "codex")
$doOc = ($Only -eq "all" -or $Only -eq "opencode")
$doHermes = ($Only -eq "all" -or $Only -eq "hermes")
$doPi = ($Only -eq "all" -or $Only -eq "pi")
$doLoomy = ($Only -eq "all" -or $Only -eq "loomy")

if ($doOc) {
  Write-Step "移除 OpenCode 插件"
  # 1.4.8 整改（D1）：代理已移除。卸载时只做一次性残留清理：
  # 若旧版曾把 baseURL 指向 8082，优先用自动备份还原；没有备份则提示手工修正。
  try {
    $ocCfgCandidates = @(
      (Join-Path $HomeDir ".config\opencode\opencode.jsonc"),
      (Join-Path $HomeDir ".config\opencode\opencode.json")
    )
    foreach ($cfg in $ocCfgCandidates) {
      if (-not (Test-Path -LiteralPath $cfg)) { continue }
      $cfgText = Get-Content -LiteralPath $cfg -Raw -ErrorAction SilentlyContinue
      if ($cfgText -and $cfgText -match '127\.0\.0\.1:8082') {
        $bak = Get-ChildItem (Split-Path $cfg) -Filter ((Split-Path $cfg -Leaf) + ".bak-opencode-patch-*") -File -ErrorAction SilentlyContinue |
          Sort-Object LastWriteTime -Descending | Select-Object -First 1
        if ($bak) {
          Copy-Item -LiteralPath $bak.FullName -Destination $cfg -Force
          Write-Ok ("残留补丁配置已用备份还原：" + $bak.Name)
        } else {
          Write-Warn ("配置仍指向 8082 且无自动备份，请手工把 baseURL 改回：" + $cfg)
        }
      }
    }
    $pidFile = Join-Path $HomeDir ".agent-memory\opencode-patch-proxy.pid"
    if (Test-Path -LiteralPath $pidFile) {
      try {
        $pidObj = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
        if ($pidObj -and $pidObj.pid) {
          $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + [int]$pidObj.pid) -ErrorAction SilentlyContinue
          if ($proc -and $proc.CommandLine -match 'patch-proxy') {
            $proc.Terminate() | Out-Null
            Write-Ok "残留补丁代理已停止"
          }
        }
      } catch {}
      [System.IO.File]::Delete($pidFile)
    }
  } catch {
    Write-Warn ("残留补丁清理失败（可手工检查）: " + $_.Exception.Message)
  }
  $ocDirs = @()
  $ocRoot = Join-Path $HomeDir ".config\opencode\plugins"
  if (Test-Path $ocRoot) {
    $ocDirs = @(Get-ChildItem $ocRoot -Directory -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -eq "agent-local-memory" -or $_.Name -like "agent-local-memory-*" } |
      ForEach-Object { $_.FullName })
  }
  if (-not $ocDirs.Count) { $ocDirs = @((Join-Path $ocRoot "agent-local-memory")) }
  foreach ($ocDir in $ocDirs) {
    if (Test-Path (Join-Path $ocDir "engine\cli.mjs")) {
      foreach ($name in @("local-memory.ts", "package.json")) {
        $f = Join-Path $ocDir $name
        if (Test-Path $f) {
          Copy-Item $f ($f + ".bak-uninstall") -Force
          [System.IO.File]::Delete($f)
        }
      }
      Write-Ok ("OpenCode 插件已禁用 -> " + $ocDir + "；共享运行时保留")
    } else {
      Remove-Dir $ocDir
    }
  }
  Remove-Dir (Join-Path $HomeDir ".config\opencode\skills\agent-local-memory-journal")
  Remove-Dir (Join-Path $HomeDir ".config\opencode\skills\agent-memory")
}

if ($Only -eq "all") {
  Write-Step "移除便携入口"
  Remove-Dir (Join-Path $HomeDir ".agent-memory\bin")
}

if ($doWb) {
  Write-Step "移除 WorkBuddy skill / 插件 / hook"
  Remove-Dir (Join-Path $HomeDir ".workbuddy\skills\agent-local-memory-journal")
  Remove-Dir (Join-Path $HomeDir ".workbuddy\skills\agent-memory")
  Remove-Dir (Join-Path $HomeDir ".workbuddy\plugins\agent-local-memory")
  Remove-Dir (Join-Path $HomeDir ".workbuddy\plugins\agent-memory")
  Remove-PromptHook (Join-Path $HomeDir ".workbuddy\settings.json") "WorkBuddy"
  Write-Log "INFO" "note" "未改动 WorkBuddy 原生记忆 ~/.workbuddy/memory/（按需在设置里关闭）" ""
}

if ($doCodex) {
  Write-Step "移除 Codex skill / hook / MCP 段"
  Remove-Dir (Join-Path $HomeDir ".codex\skills\agent-local-memory-journal")
  Remove-Dir (Join-Path $HomeDir ".codex\skills\agent-memory")
  Remove-PromptHook (Join-Path $HomeDir ".codex\hooks.json") "Codex"
  Remove-CodexAgentsBlock (Join-Path $HomeDir ".codex\AGENTS.md")

  $cfg = Join-Path $HomeDir ".codex\config.toml"
  if (Test-Path $cfg) {
    $lines = Get-Content $cfg
    $out = @()
    $skipping = $false
    foreach ($line in $lines) {
      if ($line -match '^# ── agent-memory（安装器写入') { $skipping = $true; continue }
      if ($skipping) {
        if ($line -match '^\[') { $skipping = $false }
        else { continue }
      }
      $out += $line
    }
    Copy-Item $cfg ($cfg + ".bak-uninstall") -Force
    Set-Content -Path $cfg -Value ($out -join "`r`n") -Encoding UTF8
    Write-Ok "Codex 配置段已移除（备份: config.toml.bak-uninstall）"
  }
}

if ($doHermes) {
  Write-Step "移除 Hermes skill"
  Remove-Dir (Join-Path $HomeDir ".hermes\skills\productivity\agent-local-memory-journal")
  Remove-Dir (Join-Path $HomeDir ".hermes\plugins\agent-memory")
}

if ($doPi) {
  Write-Step "移除 Pi runtime / skill / extension / MCP"
  Remove-Dir (Join-Path $HomeDir ".pi\agent\agent-memory")
  Remove-Dir (Join-Path $HomeDir ".pi\agent\skills\agent-local-memory-journal")
  $ext = Join-Path $HomeDir ".pi\agent\extensions\agent-memory.ts"
  if (Test-Path $ext) {
    Copy-Item $ext ($ext + ".bak-uninstall") -Force
    [System.IO.File]::Delete($ext)
    Write-Ok ("已移除 " + $ext)
  }
  $mcp = Join-Path $HomeDir ".pi\agent\mcp.json"
  if (Test-Path $mcp) {
    Copy-Item $mcp ($mcp + ".bak-agent-local-memory") -Force
    $j = Get-Content $mcp -Raw | ConvertFrom-Json
    if ($j.PSObject.Properties["mcpServers"] -and $j.mcpServers.PSObject.Properties["agent-local-memory"]) {
      $j.mcpServers.PSObject.Properties.Remove("agent-local-memory")
      $j | ConvertTo-Json -Depth 20 | Set-Content $mcp -Encoding UTF8
      Write-Ok "Pi MCP 条目已移除"
    }
  }
}

if ($doLoomy) {
  Write-Step "移除 Loomy 插件 / MCP / skill"
  try {
    $loomyArgs = @{ Uninstall = $true; HomeRoot = $HomeDir }
    if ($LoomyRoot) { $loomyArgs.LoomyRoot = $LoomyRoot }
    & (Join-Path $Pkg "adapters\loomy\install.ps1") @loomyArgs
    if ($LASTEXITCODE -ne 0) { Write-Warn ("Loomy 卸载失败（exit=" + $LASTEXITCODE + "）") }
  } catch {
    Write-Warn ("Loomy 卸载跳过: " + $_.Exception.Message)
  }
}

if ($Only -eq "all" -and -not $KeepRuntime) {
  Write-Step "移除共享运行时"
  foreach ($p in @(
      (Join-Path $HomeDir ".config\opencode\plugins\agent-local-memory"),
      (Join-Path $HomeDir ".codex\agent-local-memory"),
      (Join-Path $HomeDir ".workbuddy\agent-local-memory"),
      (Join-Path $HomeDir ".pi\agent\agent-local-memory"),
      (Join-Path $HomeDir ".hermes\agent-local-memory"),
      (Join-Path $HomeDir ".config\agent-local-memory")
    )) {
    Remove-Dir $p
  }
}

if ($Purge) {
  Write-Step "删除记忆数据（-Purge）"
  $data = Join-Path $HomeDir ".agent-memory"
  Remove-Dir $data
}

if ($script:LogPath) {
  $level = if ($script:WarnCount -gt 0) { "WARN" } else { "SUCCESS" }
  Write-Log $level "summary" ("ok=" + $script:OkCount + " warn=" + $script:WarnCount + " only=" + $Only) ("run=" + $script:RunId)
  Write-Host ""
  Write-Host ("卸载日志（单文件，追加）: " + $script:LogPath)
  Write-Host ("  本次 run: " + $script:RunId + "；查看本次: Select-String '" + $script:RunId + "' " + $script:LogPath)
}
Write-Host "卸载完成。包目录本身可直接删除。"