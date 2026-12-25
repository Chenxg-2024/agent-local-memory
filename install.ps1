# agent-memory 一键安装（Windows PowerShell）
# 用法：
#   .\install.ps1                 # 交互选择目标宿主（直接回车 = 1 = OpenCode 主 agent）
#   .\install.ps1 -Target codex   # 跳过交互，只装 Codex（opencode / workbuddy / hermes / pi / loomy / all）
#   .\install.ps1 -DryRun         # 只打印计划，不动磁盘
[CmdletBinding()]
param(
  [ValidateSet("all", "opencode", "workbuddy", "codex", "hermes", "pi", "loomy")]
  [string]$Target = "",
  [string]$HomeRoot = $HOME,
  [switch]$WithMcp,
  [switch]$DryRun,
  # 增量升级：跳过宿主注册（已注册过时用），只刷新本包文件与 skill
  [switch]$UpgradeOnly,
  # 安装日志目录（默认 {包目录}\logs）
  [string]$LogDir = "",
  # 直接安装：不询问，全部用默认值（目标/ MCP / 停用旧版）
  [switch]$Yes,
  # 向导默认值演练：打印每个默认选项但不等待输入（测试/远程终端用）
  [switch]$WizardDefaults,
  # 指定 Loomy 配置目录（测试或多实例）
  [string]$LoomyRoot = "",
  # 允许「升级前备份失败」时继续安装（默认中止，避免失去回滚点）
  [switch]$AllowNoBackup,
  # 升级完成后不自动替换/重启 GUI（默认自动，确保新版本立即生效）
  [switch]$NoGuiRestart,
  # 不修正明显落后的 per-agent 覆盖（默认修正 contextMaxItems<3 / contextBudget<1000）
  [switch]$NoConfigFix,
  # 不自动提权（默认需要管理员时弹 UAC；-NoElevate 保持当前权限）
  [switch]$NoElevate,
  # 1.5.11-fixed：强制使用包内 Node（忽略系统 Node），用于回退/演练
  [switch]$UseBundledNode,
  # 检测到 OpenCode 占用 DLL 时不自动关闭（直接停止并回滚；默认交互选择/ -Yes 自动关闭）
  [switch]$NoCloseHost,
  # 显式允许在宿主运行时继续：不杀进程，锁定文件走重命名/跳过 + pending 记录
  [switch]$AllowRunningHost,
  # 显式允许关闭 OpenCode（-Yes 无人值守时必须加它才会关闭；交互模式选 1 等价）
  [switch]$CloseHost,
  # 内部标记：已经提权过的子进程，防止递归提权
  [switch]$Elevated,
  # 内部：提权前的原用户（安装结束把运行时 ACL 归还原用户）
  [string]$OriginalUser = "",
  # 不写日志
  [switch]$NoLog
)

$ErrorActionPreference = "Stop"
try {
  [Console]::OutputEncoding = [Text.Encoding]::UTF8
  $OutputEncoding = [Text.Encoding]::UTF8
} catch {}
$Pkg = $PSScriptRoot
# 1.5.0：安装脚本在仓库 scripts/，包根在 programfiles/agent-memory-cross；复制进包内则用自身。
if ((Split-Path $Pkg -Leaf) -eq "scripts") {
  $candidate = Join-Path (Split-Path $Pkg -Parent) "programfiles\agent-memory-cross"
  if (Test-Path (Join-Path $candidate "package.json")) { $Pkg = $candidate }
}
$MetaPath = Join-Path $Pkg "project-meta.json"
$Meta = $null
if (Test-Path $MetaPath) {
  try { $Meta = Get-Content $MetaPath -Raw | ConvertFrom-Json } catch {}
}
$RuntimeVersion = if ($Meta -and $Meta.version) { [string]$Meta.version } else { "" }
if (-not $RuntimeVersion) {
  Write-Host "[fail] 缺少或无法解析 project-meta.json/version；版本唯一来源缺失，安装中止" -ForegroundColor Red
  exit 2
}
$ProductName = if ($Meta -and $Meta.product) { [string]$Meta.product } else { "agent-memory" }
# 1.5.14-fixed r2（D8）：releaseLabel 用于横幅/版本显示/标记文件；GUI health 与三段版本号比对仍用 $RuntimeVersion。
$ReleaseLabel = if ($Meta -and $Meta.releaseLabel) { [string]$Meta.releaseLabel } else { $RuntimeVersion }
# 1.5.14-fixed r2：手动安装默认目标改回 OpenCode（交互直接回车 = 1 = OpenCode；-Yes/非交互同）。
$DefaultTarget = if ($Meta -and $Meta.defaults -and $Meta.defaults.target) { [string]$Meta.defaults.target } else { "opencode" }
if ($DefaultTarget -notin @("opencode", "codex", "workbuddy", "pi", "loomy", "hermes", "all")) { $DefaultTarget = "opencode" }
$DefaultWithMcp = [bool]($Meta -and $Meta.defaults -and $Meta.defaults.withMcp)
$DefaultDisableOld = if ($Meta -and $Meta.defaults -and $null -ne $Meta.defaults.disableOld) { [bool]$Meta.defaults.disableOld } else { $true }
$AgentOrder = if ($Meta -and $Meta.agents) { @($Meta.agents) } else { @("opencode", "codex", "workbuddy", "pi", "loomy", "hermes") }
$script:AutoDefaults = [bool]$WizardDefaults -or [Environment]::GetEnvironmentVariable("AGENT_MEMORY_WIZARD_DEFAULTS") -eq "1"
$script:DisableOld = $DefaultDisableOld
$HomeDir = $HomeRoot
if ($DryRun -and -not $LogDir) { $NoLog = $true }
$script:LogPath = ""
$script:LogLock = ""
$script:RunId = ""
$script:Category = "install"
$script:HostName = $Target
$script:OkCount = 0
$script:WarnCount = 0
$script:HardSkip = 0
$script:HardSkipHosts = @()
$script:StepCount = 0
$script:LastBackupPath = ""
$script:PendingReplace = @()
$script:InRuntimeInstall = $false
$script:RuntimeRestored = $false

# ── 0. Node 选择：1.5.11-fixed 系统 Node ≥22.5 优先，包内 node.exe 兜底 ──
$BundledNode = Join-Path $Pkg "runtime\win32-x64\node.exe"
$BundledNodeExists = Test-Path -LiteralPath $BundledNode
$SystemNodeCmd = Get-Command node -ErrorAction SilentlyContinue
$SystemNodePath = if ($SystemNodeCmd -and $SystemNodeCmd.Source) { [string]$SystemNodeCmd.Source } else { "" }
$SystemNodeVersion = ""
if ($SystemNodePath -and -not $UseBundledNode) {
  try { $SystemNodeVersion = [string]((& $SystemNodePath -p "process.versions.node" 2>$null) | Select-Object -First 1) } catch { $SystemNodeVersion = "" }
}
function Test-NodeSupported([string]$v) {
  try {
    $p = ([string]$v).Trim().TrimStart("v").Split(".")
    $major = [int]$p[0]; $minor = [int]$p[1]
    return ($major -gt 22) -or (($major -eq 22) -and ($minor -ge 5))
  } catch { return $false }
}
$UsingSystemNode = (-not $UseBundledNode) -and [bool]$SystemNodePath -and (Test-NodeSupported $SystemNodeVersion)
if ($UsingSystemNode) {
  $NodeExe = $SystemNodePath
  $NodeMode = "system"
} elseif ($BundledNodeExists) {
  $NodeExe = $BundledNode
  $NodeMode = "bundled"
} else {
  $NodeExe = "node"
  $NodeMode = "none"
}

# ── 0.1 变更门禁（U-32，强制）：安装前包内自检，失败立即中止 ──
if (-not $DryRun) {
  Write-Host "变更纪律：任何更改/升级/修订/删除，改动前必须跑 tools\change-gate.mjs --quick，完成后必须跑 --full（U-32）。"
  $GateScript = Join-Path $Pkg "tools\change-gate.mjs"
  if (-not (Test-Path -LiteralPath $GateScript)) {
    Write-Host "[fail] 缺少 tools\change-gate.mjs，安装中止（U-32）" -ForegroundColor Red
    exit 1
  }
  # 从已安装运行时再安装：只校验运行时完整性，不要求源码仓专属文件（REVIEW/三件套/scripts）。
  $RuntimePkg = Test-Path (Join-Path $Pkg "runtime.json")
  if ($RuntimePkg) {
    & $NodeExe $GateScript --runtime --runtime-dir $Pkg
  } else {
    & $NodeExe $GateScript --package
  }
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[fail] 变更门禁未通过，安装中止（U-32）" -ForegroundColor Red
    exit 1
  }
  Write-Host "[ ok ] 变更门禁（安装前）通过"
}

# ── 0. 默认提权 ──
# 安装需要写 C:\Users\Public\Loomy（ACL 保护）和可能的系统目录；默认请求管理员。
# -NoElevate 关闭；-Elevated 是提权后子进程的内部标记，防止递归。
function Test-IsAdmin {
  try {
    $id = [Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object Security.Principal.WindowsPrincipal($id)
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
  } catch {
    return $false
  }
}
if (-not $Elevated -and -not $NoElevate -and -not (Test-IsAdmin)) {
  $uacEnabled = $true
  try {
    $ls = Get-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System" -ErrorAction Stop
    if ($null -ne $ls.EnableLUA -and [int]$ls.EnableLUA -eq 0) { $uacEnabled = $false }
  } catch {}
  $scriptPath = $PSCommandPath
  if (-not $scriptPath) { $scriptPath = $MyInvocation.MyCommand.Path }
  $exe = "powershell.exe"
  try { $exe = (Get-Process -Id $PID).Path } catch {}
  $argList = @(
    "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ('"' + $scriptPath + '"'),
    "-Elevated", "-HomeRoot", ('"' + $HomeDir + '"')
  )
  if ($Target) { $argList += @("-Target", $Target) }
  if ($WithMcp) { $argList += "-WithMcp" }
  if ($UpgradeOnly) { $argList += "-UpgradeOnly" }
  if ($LogDir) { $argList += @("-LogDir", ('"' + $LogDir + '"')) }
  if ($Yes) { $argList += "-Yes" }
  if ($WizardDefaults) { $argList += "-WizardDefaults" }
  if ($LoomyRoot) { $argList += @("-LoomyRoot", ('"' + $LoomyRoot + '"')) }
  if ($AllowNoBackup) { $argList += "-AllowNoBackup" }
  if ($NoGuiRestart) { $argList += "-NoGuiRestart" }
  if ($NoConfigFix) { $argList += "-NoConfigFix" }
  if ($NoCloseHost) { $argList += "-NoCloseHost" }
  if ($CloseHost) { $argList += "-CloseHost" }
  $currentUser = ""
  try { $currentUser = [Security.Principal.WindowsIdentity]::GetCurrent().Name } catch {}
  if ($OriginalUser) {
    $argList += @("-OriginalUser", ('"' + $OriginalUser + '"'))
  } elseif ($currentUser) {
    $argList += @("-OriginalUser", ('"' + $currentUser + '"'))
  }
  if ($NoLog) { $argList += "-NoLog" }
  if ($DryRun) {
    Write-Host ("[dry ] 需要管理员：将提权重启 " + $exe + " " + ($argList -join " "))
  } else {
    if ($uacEnabled) {
      Write-Host "[step] 需要管理员权限：正在请求 UAC 提权（取消则改用当前权限继续）..."
    } else {
      Write-Host "[warn] UAC 已关闭：尝试直接以管理员身份重启，不弹窗。"
    }
    try {
      $p = Start-Process -FilePath $exe -ArgumentList $argList -Verb RunAs -Wait -PassThru -ErrorAction Stop
      exit $p.ExitCode
    } catch {
      Write-Host ("[warn] 提权未完成（" + $_.Exception.Message + "），继续以当前权限安装。")
    }
  }
}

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

# 单文件日志：logs\agent-memory.log（追加 + .lock 互斥 + 5MB 轮转）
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

function Start-InstallLog {
  if ($NoLog) { return }
  try {
    $root = if ($LogDir) { $LogDir } else { Join-Path $Pkg "logs" }
    New-Item -ItemType Directory -Force -Path $root | Out-Null
    $script:LogPath = Join-Path $root "agent-memory.log"
    $script:LogLock = $script:LogPath + ".lock"
    $script:RunId = New-RunId ("install-" + $Target)
    Write-Log "INFO" "run.start" ("target=" + $Target + " home=" + $HomeDir + " dryRun=" + [bool]$DryRun + " withMcp=" + [bool]$WithMcp + " upgradeOnly=" + [bool]$UpgradeOnly + " ps=" + $PSVersionTable.PSVersion.ToString() + " node=" + (& $NodeExe -v 2>&1)) ("pkg=" + $Pkg)
  } catch {
    $script:LogPath = ""
    Write-Host ("[warn] 无法写安装日志: " + $_.Exception.Message)
  }
}

$BannerVersion = if ($ReleaseLabel -ne $RuntimeVersion) { $ReleaseLabel + "（基础 " + $RuntimeVersion + "）" } else { $ReleaseLabel }
Write-Host ("=== " + $ProductName + " " + $BannerVersion + " 安装器 ===")
Write-Host "包目录: $Pkg"

$nodeCmd = if ($NodeExe -ne "node") { Get-Item $NodeExe } else { Get-Command node -ErrorAction SilentlyContinue }
if (-not $nodeCmd) {
  throw "未找到 node：包内 runtime\win32-x64\node.exe 缺失，系统也没有 Node.js 22.5+。请使用完整安装包。"
}
$nodeVersion = (& $NodeExe -p "process.versions.node" 2>$null)
if (-not (Test-NodeSupported ([string]$nodeVersion))) {
  throw ("Node.js 版本不满足：当前 " + $nodeVersion + "，需要 22.5.0+。请升级系统 Node，或使用完整安装包（-UseBundledNode）。")
}
Write-Host ("Node:   v" + $nodeVersion + $(if ($UsingSystemNode) { "（系统：" + $SystemNodePath + "）" } elseif ($NodeExe -ne "node") { "（包内）" } else { "（PATH）" }))

# ── 目标宿主：-Yes 直接默认；无 -Target 时进入交互选择（直接回车 = 默认 1 = OpenCode 主 agent） ──
$HostLabels = @{
  opencode  = "OpenCode（默认）"
  codex     = "Codex"
  workbuddy = "WorkBuddy"
  pi        = "Pi"
  loomy     = "Loomy"
  hermes    = "Hermes"
  all       = "全部检测到的宿主"
}
$HostChoices = @()
foreach ($id in @($AgentOrder + "all")) {
  $label = if ($HostLabels.ContainsKey($id)) { $HostLabels[$id] } else { $id }
  $HostChoices += [pscustomobject]@{ Id = $id; Label = $label }
}
$DefaultChoice = [Math]::Max(1, [Array]::IndexOf(@($HostChoices.Id), $DefaultTarget) + 1)

function Ask-Default([string]$label, [string]$default) {
  if ($script:AutoDefaults) {
    Write-Host ("  " + $label + " [" + $default + "] -> 默认")
    return $default
  }
  $answer = Read-Host ($label + " [" + $default + "]")
  if ([string]::IsNullOrWhiteSpace($answer)) { return $default }
  return $answer.Trim()
}

if ($Yes -and -not $Target) { $Target = $DefaultTarget }
if (-not $Target) {
  $nonInteractive = (-not $script:AutoDefaults) -and ([Console]::IsInputRedirected -or [Environment]::GetEnvironmentVariable("AGENT_MEMORY_NONINTERACTIVE") -eq "1")
  if ($nonInteractive) {
    $Target = $DefaultTarget
    Write-Host ("[info] 非交互环境（CLI/CI），默认目标: " + $Target)
  } else {
    Write-Host ""
    Write-Host "=== 选择目标宿主（以哪个 agent 为准） ==="
    for ($i = 0; $i -lt $HostChoices.Count; $i++) {
      $mark = if (($i + 1) -eq $DefaultChoice) { "  ← 默认" } else { "" }
      Write-Host ("  " + ($i + 1) + ") " + $HostChoices[$i].Label + $mark)
    }
    $picked = ""
    for ($try = 0; $try -lt 5; $try++) {
      $answer = Ask-Default "请输入编号" ([string]$DefaultChoice)
      $text = $answer.Trim().ToLower()
      $num = 0
      if ([int]::TryParse($text, [ref]$num) -and $num -ge 1 -and $num -le $HostChoices.Count) {
        $picked = $HostChoices[$num - 1].Id
        break
      }
      if ($HostChoices.Id -contains $text) { $picked = $text; break }
      Write-Host ("[warn] 无效输入，请输入 1-" + $HostChoices.Count)
    }
    if (-not $picked) {
      $picked = $DefaultTarget
      Write-Host ("[warn] 输入无效，使用默认: " + $picked)
    }
    $Target = $picked
  }
}
$script:HostName = $Target
if (-not $Yes -and -not $UpgradeOnly) {
  $mcpAnswer = Ask-Default "是否安装 MCP 工具（y/N）" $(if ($DefaultWithMcp) { "Y" } else { "N" })
  if ($mcpAnswer -match '^(y|yes|true|1|是)$') { $WithMcp = $true }
  $oldAnswer = Ask-Default "升级时停用旧版本插件（Y/n）" $(if ($DefaultDisableOld) { "Y" } else { "n" })
  $script:DisableOld = $oldAnswer -notmatch '^(n|no|false|0|否)$'
}
Write-Host ("目标:   " + $Target + $(if ($DryRun) { " (DryRun)" } else { "" }))
$VersionLine = if ($ReleaseLabel -ne $RuntimeVersion) { "v" + $ReleaseLabel + "（基础 " + $RuntimeVersion + "）" } else { "v" + $ReleaseLabel }
Write-Host ("版本:   " + $VersionLine)
Write-Host ("MCP:    " + $(if ($WithMcp) { "启用" } else { "不启用（hook 优先）" }))
Write-Host ("旧版本: " + $(if ($script:DisableOld) { "停用并归档" } else { "保留" }))

Start-InstallLog
if ($script:LogPath) { Write-Host ("日志:   " + $script:LogPath) }

# 1.5.10：安装前配置预检（只读）。损坏/结构异常时整体中止，避免“先装一半再失败”的混合状态。
# 1.5.14-fixed r2（D6）：覆盖 Codex hooks.json / WorkBuddy settings.json / Pi mcp.json / Loomy opencode.json；
# Codex config.toml（-WithMcp 时追加）只查 UTF-8 可读，不做严格 TOML 解析（避免误杀真实配置）。
$preflightConfigs = @()
if ($Target -eq "all" -or $Target -eq "codex") { $preflightConfigs += [pscustomobject]@{ host = "Codex"; path = (Join-Path $HomeDir ".codex\hooks.json") } }
if ($Target -eq "all" -or $Target -eq "workbuddy") { $preflightConfigs += [pscustomobject]@{ host = "WorkBuddy"; path = (Join-Path $HomeDir ".workbuddy\settings.json") } }
if ($Target -eq "all" -or $Target -eq "pi") { $preflightConfigs += [pscustomobject]@{ host = "Pi"; path = (Join-Path $HomeDir ".pi\agent\mcp.json") } }
if ($Target -eq "all" -or $Target -eq "loomy") {
  $loomyPreflightRoots = @()
  if ($LoomyRoot) {
    $loomyPreflightRoots += $LoomyRoot
  } else {
    $loomyPublic = "C:\Users\Public\Loomy"
    if (Test-Path -LiteralPath $loomyPublic) {
      try {
        Get-ChildItem -LiteralPath $loomyPublic -Directory -ErrorAction SilentlyContinue | ForEach-Object {
          # 1.5.14-fixed r2（GLM r2 复核 P3）：公共路径同时接受子目录布局与根布局。
          if ((Test-Path -LiteralPath (Join-Path $_.FullName "opencode\opencode.json")) -or (Test-Path -LiteralPath (Join-Path $_.FullName "opencode.json"))) { $loomyPreflightRoots += $_.FullName }
        }
      } catch {}
    }
    foreach ($candidate in @(
        (Join-Path $HomeDir ".local\share\loomy"),
        (Join-Path $HomeDir ".config\loomy-opencode"),
        (Join-Path $HomeDir ".config\loomy")
      )) {
      if ((Test-Path -LiteralPath (Join-Path $candidate "opencode.json")) -or (Test-Path -LiteralPath (Join-Path $candidate "opencode\opencode.json"))) { $loomyPreflightRoots += $candidate }
    }
  }
  foreach ($lr in @($loomyPreflightRoots | Select-Object -Unique)) {
    # 1.5.14-fixed r2（GLM r2 复核 P2-2）：Loomy 根布局（<root>\opencode.json）与子目录布局（<root>\opencode\opencode.json）都预检。
    foreach ($lrRel in @("opencode\opencode.json", "opencode.json")) {
      $lrCfg = Join-Path $lr $lrRel
      if (Test-Path -LiteralPath $lrCfg) { $preflightConfigs += [pscustomobject]@{ host = "Loomy"; path = $lrCfg } }
    }
  }
}
foreach ($cfg in $preflightConfigs) {
  if (-not (Test-Path -LiteralPath $cfg.path)) { continue }
  try {
    $pj = Get-Content -LiteralPath $cfg.path -Raw | ConvertFrom-Json
    if ($null -eq $pj -or $pj -is [System.Array] -or -not ($pj -is [pscustomobject])) { throw "顶层不是对象" }
    # hooks:null/非对象交由安装阶段 HardSkip（不写盘、不重建），预检只拦 JSON 损坏/顶层异常。
  } catch {
    Write-Host ("[fail] " + $cfg.host + " 配置预检失败，安装中止（未写盘）：" + $cfg.path + " :: " + $_.Exception.Message) -ForegroundColor Red
    exit 1
  }
}
if ($WithMcp -and ($Target -eq "all" -or $Target -eq "codex")) {
  $codexToml = Join-Path $HomeDir ".codex\config.toml"
  if (Test-Path -LiteralPath $codexToml) {
    try {
      [void][IO.File]::ReadAllText($codexToml, [Text.Encoding]::UTF8)
    } catch {
      Write-Host ("[fail] Codex 配置预检失败（config.toml 不可读），安装中止（未写盘）：" + $codexToml + " :: " + $_.Exception.Message) -ForegroundColor Red
      exit 1
    }
  }
}

# 共享运行时：谁先安装就落在谁的目录；后续 agent 复用第一个有效运行时。
# 指针文件只记录“第一个运行时的位置”，不存任何依赖。
$PointerFile = Join-Path $HomeDir ".config\agent-local-memory\runtime.json"
$RuntimeCandidates = @(
  [pscustomobject]@{ host = "opencode"; path = (Join-Path $HomeDir ".config\opencode\plugins\agent-local-memory") },
  [pscustomobject]@{ host = "codex"; path = (Join-Path $HomeDir ".codex\agent-local-memory") },
  [pscustomobject]@{ host = "workbuddy"; path = (Join-Path $HomeDir ".workbuddy\agent-local-memory") },
  [pscustomobject]@{ host = "pi"; path = (Join-Path $HomeDir ".pi\agent\agent-local-memory") },
  [pscustomobject]@{ host = "hermes"; path = (Join-Path $HomeDir ".hermes\agent-local-memory") },
  [pscustomobject]@{ host = "fallback"; path = (Join-Path $HomeDir ".config\agent-local-memory\runtime") }
)

function Test-Runtime([string]$path) {
  return (Test-Path (Join-Path $path "engine\cli.mjs")) -and (Test-Path (Join-Path $path "engine\hook-bridge.mjs"))
}

function Read-RuntimePointer {
  if (-not (Test-Path $PointerFile)) { return "" }
  try {
    $j = Get-Content $PointerFile -Raw | ConvertFrom-Json
    $p = [string]$j.path
    if ($p -and (Test-Runtime $p)) { return $p }
  } catch {}
  return ""
}

function Find-LegacyRuntime {
  # 兼容旧版目录名（如 agent-local-memory-1.2.2）以及没有 runtime.json 的手工安装。
  $roots = @(
    (Join-Path $HomeDir ".config\opencode\plugins"),
    (Join-Path $HomeDir ".codex"),
    (Join-Path $HomeDir ".workbuddy"),
    (Join-Path $HomeDir ".pi\agent"),
    (Join-Path $HomeDir ".hermes")
  )
  $found = @()
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    try {
      Get-ChildItem $root -Directory -Force -ErrorAction Stop |
        Where-Object { $_.Name -match '^agent-local-memory([-.]|$)' } |
        ForEach-Object {
          if (Test-Runtime $_.FullName) { $found += $_.FullName }
        }
    } catch {}
  }
  if (-not $found.Count) { return "" }
  # 多个运行时并存时，优先文件更完整、最近更新的那个。
  $scored = foreach ($p in $found) {
    $cli = Join-Path $p "engine\cli.mjs"
    $mtime = if (Test-Path $cli) { (Get-Item $cli).LastWriteTimeUtc } else { [datetime]::MinValue }
    $score = 0
    if (Test-Path (Join-Path $p "models\bge-small-zh-v1.5\onnx\model_quantized.onnx")) { $score += 2 }
    if (Test-Path (Join-Path $p "node_modules\onnxruntime-node\dist\ort-bundle.cjs")) { $score += 2 }
    if (Test-Path (Join-Path $p "engine\mcp-server.mjs")) { $score += 1 }
    [pscustomobject]@{ path = $p; mtime = $mtime; score = $score }
  }
  return ($scored | Sort-Object score, mtime -Descending | Select-Object -First 1).path
}

function Get-InstalledPluginEntries {
  # 扫描所有可能被宿主加载的 local-memory.ts 入口；用于发现新旧插件并存。
  $roots = @(
    (Join-Path $HomeDir ".config\opencode\plugins"),
    (Join-Path $HomeDir ".codex"),
    (Join-Path $HomeDir ".workbuddy"),
    (Join-Path $HomeDir ".pi\agent"),
    (Join-Path $HomeDir ".hermes")
  )
  $entries = @()
  foreach ($root in $roots) {
    if (-not (Test-Path $root)) { continue }
    try {
      Get-ChildItem $root -Directory -Force -ErrorAction Stop |
        Where-Object { $_.Name -match '^agent-(local-)?memory' } |
        ForEach-Object {
          $entry = Join-Path $_.FullName "local-memory.ts"
          if (-not (Test-Path $entry)) { return }
          $text = ""
          try { $text = [IO.File]::ReadAllText($entry, [Text.Encoding]::UTF8) } catch {}
          $file = Get-Item $entry
          $entries += [pscustomobject]@{
            dir   = $_.FullName
            entry = $entry
            size  = $file.Length
            p0    = $text.Contains("[agent-memory-p0-rules]") -and $text.Contains("P0 铁律注入 system")
          }
        }
    } catch {}
  }
  return @($entries | Sort-Object entry -Unique)
}

function Disable-DuplicatePlugins([string]$canonical, [string]$alsoKeep = "") {
  $entries = @(Get-InstalledPluginEntries)
  # 路径归一化后比较：$SharedRuntime 可能是正斜杠形态，Get-ChildItem 给反斜杠，直比会误判主目录为重复。
  # 1.5.14-fixed r2：支持同时保留共享运行时与目标 OpenCode 插件入口两处合法路径。
  $keepPaths = @{}
  foreach ($k in @($canonical, $alsoKeep)) {
    if (-not $k) { continue }
    try { $keepPaths[([IO.Path]::GetFullPath($k)).TrimEnd('\').ToLowerInvariant()] = $true } catch {}
  }
  $dups = @($entries | Where-Object {
      $key = ([IO.Path]::GetFullPath($_.dir)).TrimEnd('\').ToLowerInvariant()
      -not $keepPaths.ContainsKey($key)
    })
  if (-not $dups.Count) {
    Write-Ok ("插件入口唯一（" + $entries.Count + " 个，全部指向 " + $canonical + "）")
    return
  }
  Write-Warn ("发现重复插件入口 " + $dups.Count + " 个，可能导致新旧同时注入：")
  foreach ($d in $dups) {
    Write-Host ("       " + $d.entry + "  " + [math]::Round($d.size / 1KB) + "KB  P0=" + $d.p0)
  }
  if (-not $script:DisableOld) {
    Write-Warn "已按 -KeepOldPlugin 保留；建议只保留一个入口"
    return
  }
  $disabled = Join-Path $HomeDir ".config\opencode\plugins-disabled"
  if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $disabled | Out-Null }
  foreach ($d in $dups) {
    $dest = Join-Path $disabled ((Split-Path $d.dir -Leaf) + "-" + (Get-Date -Format "yyyyMMddHHmmss"))
    if ($DryRun) { Write-Dry ("停用重复插件 " + $d.dir + " -> " + $dest); continue }
    try {
      Move-Item -LiteralPath $d.dir -Destination $dest -Force -ErrorAction Stop
      Write-Ok ("已停用重复插件 -> " + $dest)
    } catch {
      Write-Warn ("重复插件停用失败（可能被占用）: " + $d.dir + " : " + $_.Exception.Message)
    }
  }
}

function Find-SharedRuntime {
  $fromPointer = Read-RuntimePointer
  if ($fromPointer) { return $fromPointer }
  foreach ($c in $RuntimeCandidates) {
    if (Test-Runtime $c.path) { return $c.path }
  }
  $legacy = Find-LegacyRuntime
  if ($legacy) { return $legacy }
  return ""
}

function Target-Runtime([string]$target) {
  $byHost = @{}
  foreach ($c in $RuntimeCandidates) { $byHost[$c.host] = $c.path }
  if ($byHost.ContainsKey($target)) { return $byHost[$target] }
  if (Test-Path (Join-Path $HomeDir ".config\opencode")) { return $byHost["opencode"] }
  if (Test-Path (Join-Path $HomeDir ".codex")) { return $byHost["codex"] }
  if (Test-Path (Join-Path $HomeDir ".workbuddy")) { return $byHost["workbuddy"] }
  if (Test-Path (Join-Path $HomeDir ".pi\agent")) { return $byHost["pi"] }
  return $byHost["fallback"]
}

$SharedRuntime = Find-SharedRuntime
$IsFirstRuntime = $false
if (-not $SharedRuntime) {
  $SharedRuntime = Target-Runtime $Target
  $IsFirstRuntime = $true
}

# 目录名与版本解耦：新装统一 agent-local-memory；旧版 agent-local-memory-x.y.z 尽量原地改名。
# 只在 -Target all 时迁移，确保 Codex / WorkBuddy / Pi / Loomy 的 hook 与 sidecar 同批重写。
function Move-RuntimeToCanonical([string]$path) {
  if (-not $path) { return $path }
  $leaf = Split-Path $path -Leaf
  if ($leaf -notmatch '^agent-local-memory-\d+\.') { return $path }
  if ($Target -ne "all") {
    Write-Host ("[warn] 旧运行时目录未迁移（" + $leaf + "）：请用 -Target all 运行一次，或重装后手工统一目录名")
    return $path
  }
  if ($DryRun) {
    Write-Host ("[dry ] 旧运行时目录将统一为 agent-local-memory -> " + (Split-Path $path -Parent))
    return $path
  }
  $parent = Split-Path $path -Parent
  $canonical = Join-Path $parent "agent-local-memory"
  if ((Test-Path $canonical) -and (Test-Runtime $canonical)) {
    Write-Host ("[ ok ] 复用已存在的规范运行时 -> " + $canonical)
    return $canonical
  }
  try {
    Move-Item -LiteralPath $path $canonical -Force
    Write-Host ("[ ok ] 旧运行时目录已统一 -> " + $canonical)
    return $canonical
  } catch {
    Write-Host ("[warn] 运行时目录改名失败（可能被运行中的宿主占用）：" + $_.Exception.Message)
    Write-Host ("[warn] 当前继续使用 " + $path + "；重启宿主后再跑一次 -Target all 即可完成统一")
    return $path
  }
}
$SharedRuntime = Move-RuntimeToCanonical $SharedRuntime
$OldRuntimeVersion = ""
try {
  $oldMarker = Join-Path $SharedRuntime "runtime.json"
  if (Test-Path $oldMarker) {
    $oldObj = Get-Content $oldMarker -Raw | ConvertFrom-Json
    if ($oldObj -and $oldObj.version) { $OldRuntimeVersion = [string]$oldObj.version }
  }
} catch {}
$HadRuntime = [bool]$OldRuntimeVersion -or (Test-Path (Join-Path $SharedRuntime "engine\cli.mjs"))
if ($OldRuntimeVersion) {
  $rel = if ($OldRuntimeVersion -eq $RuntimeVersion) { "同版本重装" } else { "升级 " + $OldRuntimeVersion + " -> " + $RuntimeVersion }
  Write-Host ("检测到已安装: v" + $OldRuntimeVersion + "（" + $rel + "）")
  if (-not $DryRun) {
    $bak = Join-Path $SharedRuntime ("runtime.json.bak-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
    try { Copy-Item -LiteralPath (Join-Path $SharedRuntime "runtime.json") $bak -Force } catch {}
  }
} else {
  Write-Host "检测到: 未安装（首次安装）"
}
# 2026-12-21：全新安装标记（仅首次安装且数据目录无既有记忆数据时）；供新装首启自动闸门使用；升级/重装不写。
if (-not $DryRun -and -not $HadRuntime) {
  $gateDataDir = Join-Path $HomeDir ".agent-memory"
  $hadMemData = (Test-Path -LiteralPath (Join-Path $gateDataDir "memory.shard")) -or (Test-Path -LiteralPath (Join-Path $gateDataDir "opts.json")) -or (Test-Path -LiteralPath (Join-Path $gateDataDir "backups"))
  if (-not $hadMemData) {
    try {
      New-Item -ItemType Directory -Path $gateDataDir -Force | Out-Null
      if (-not (Test-Path -LiteralPath (Join-Path $gateDataDir "node-auto-gate.json"))) {
        Set-Content -LiteralPath (Join-Path $gateDataDir "node-auto-gate-pending.json") -Value ((Get-Date).ToString("o")) -Encoding UTF8
        Write-Log "INFO" "fresh-install.marker" "node-auto-gate-pending.json" ""
      }
    } catch {}
  }
}
Write-Host ("运行时: " + $SharedRuntime + $(if ($IsFirstRuntime) { "（首个安装，建立）" } else { "（复用已有）" }))

# 便携入口：skill 只引用 ~/.agent-memory/bin，不写死用户名/运行时路径；换设备/换目录仍可用。
function Write-MemoryBin {
  $bin = Join-Path $HomeDir ".agent-memory\bin"
  if ($DryRun) { Write-Dry ("写便携入口 -> " + $bin); return }
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  $nodeRun = Join-Path $SharedRuntime "runtime\node-run.cmd"
  $pairs = @(
    @{ name = "memory.cmd"; target = (Join-Path $SharedRuntime "engine\cli.mjs") },
    @{ name = "mcp-server.cmd"; target = (Join-Path $SharedRuntime "engine\mcp-server.mjs") },
    @{ name = "mcp-http.cmd"; target = (Join-Path $SharedRuntime "engine\mcp-http.mjs") }
  )
  foreach ($pair in $pairs) {
    $text = "@echo off`r`n`"$nodeRun`" `"$($pair.target)`" %*`r`n"
    try {
      Write-CmdFile (Join-Path $bin $pair.name) $text
    } catch {
      Write-Warn ("便携入口写入失败（" + $pair.name + "）: " + $_.Exception.Message)
    }
  }
  # 1.5.2：稳定治理入口。经 node-run.cmd（系统/包内统一），内部由薄启动器解析 runtime.json；不依赖 PATH。
  $gov = Join-Path $bin "governance.cmd"
  $govText = "@echo off`r`n`"$nodeRun`" `"$SharedRuntime\skills\project-governance\bin\governance.mjs`" %*`r`n"
  try {
    Write-CmdFile $gov $govText
  } catch {
    Write-Warn ("稳定治理入口写入失败（governance.cmd）: " + $_.Exception.Message)
  }
  Write-Ok ("便携入口 -> " + $bin + "（memory.cmd / mcp-server.cmd / mcp-http.cmd / governance.cmd）")
  # 1.4.8：把 ~/.agent-memory/bin 幂等写入用户 PATH，新终端可直接用 memory（旧终端用绝对路径）。
  # 仅当 HomeRoot 就是当前用户 HOME 时写；自定义 HomeRoot（演练/便携）不污染真实用户 PATH。
  if ($HomeDir -ne $HOME) {
    Write-Skip ("自定义 HomeRoot：跳过用户 PATH 写入（" + $bin + "）")
    return
  }
  try {
    $cur = [Environment]::GetEnvironmentVariable("Path", "User")
    $parts = @(([string]$cur -split ';') | Where-Object { $_ -and $_.Trim() })
    $norm = $bin.TrimEnd('\')
    $has = $false
    foreach ($p in $parts) { if ($p.TrimEnd('\') -ieq $norm) { $has = $true; break } }
    if (-not $has) {
      [Environment]::SetEnvironmentVariable("Path", (($parts + $bin) -join ';'), "User")
      Write-Ok ("用户 PATH 已追加 -> " + $bin + "（新终端生效）")
    } else {
      Write-Skip ("用户 PATH 已包含 " + $bin)
    }
  } catch {
    Write-Warn ("用户 PATH 写入失败: " + $_.Exception.Message)
  }
}

function Save-RuntimePointer {
  if ($DryRun) { Write-Dry ("写运行时指针 -> " + $PointerFile); return }
  New-Item -ItemType Directory -Force -Path (Split-Path $PointerFile) | Out-Null
  $marker = Join-Path $SharedRuntime "runtime.json"
  $obj = [pscustomobject]@{
    version      = $RuntimeVersion
    releaseLabel = $ReleaseLabel
    host         = $Target
    updatedAt    = (Get-Date).ToString("o")
    path         = $SharedRuntime
  }
  Write-Utf8NoBom $marker (ConvertTo-JsonText $obj)
  Write-Utf8NoBom $PointerFile (ConvertTo-JsonText ([pscustomobject]@{ version = $RuntimeVersion; releaseLabel = $ReleaseLabel; path = $SharedRuntime }))
  # 1.5.14-fixed r2（D8）：便携指针 ~/.agent-memory/runtime.json 与 .config 指针同批刷新（hook-launcher 优先读它）；
  # 否则仅安装 OpenCode 时该指针会停在旧版本且缺 releaseLabel。
  $hookPointer = Join-Path $HomeDir ".agent-memory\runtime.json"
  New-Item -ItemType Directory -Force -Path (Split-Path $hookPointer) | Out-Null
  Write-Utf8NoBom $hookPointer (ConvertTo-JsonText ([pscustomobject]@{ version = $RuntimeVersion; releaseLabel = $ReleaseLabel; path = $SharedRuntime; updatedAt = (Get-Date).ToString("o") }))
}

trap {
  Write-Host ""
  Write-Host ("[fail] " + $_.Exception.Message) -ForegroundColor Red
  Write-Log "ERROR" "fail" $_.Exception.Message ($_.ScriptStackTrace)
  Write-Log "ERROR" "summary" ("ok=" + $script:OkCount + " warn=" + $script:WarnCount + " err=1") ""
  # 1.5.14-fixed r2（D1/D2）：运行时安装尚未提交即失败时自动回滚运行时备份；
  # 宿主清理批次已后移到运行时校验通过之后，因此此时宿主环境未改动。
  if ($script:InRuntimeInstall -and -not $script:RuntimeRestored -and $script:LastBackupPath -and (Get-Command Restore-RuntimeBackup -ErrorAction SilentlyContinue)) {
    try { Restore-RuntimeBackup | Out-Null } catch {}
  }
  if ($script:LastBackupPath) { Write-Host ("可回滚备份: " + $script:LastBackupPath) }
  if ($script:LogPath) { Write-Host ("日志: " + $script:LogPath) }
  exit 1
}

function Write-Step([string]$text) { $script:StepCount++; Write-Host ("[step] " + $text); Write-Log "INFO" "step" $text "" }
function Write-Ok([string]$text) { $script:OkCount++; Write-Host ("[ ok ] " + $text); Write-Log "SUCCESS" "apply" $text "" }

# 1.4.7：兼容没有 Get-FileHash 的旧版 PowerShell，用 .NET 计算 SHA256。
function Get-FileSha256([string]$path) {
  try {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $fs = [System.IO.File]::OpenRead($path)
    try {
      return [System.BitConverter]::ToString($sha.ComputeHash($fs)).Replace("-", "")
    } finally {
      $fs.Close()
      $sha.Dispose()
    }
  } catch { return "" }
}
function Get-NormalizedSha256([string]$path) {
  try {
    $text = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)
    $text = [regex]::Replace($text, 'PLUGIN_BUILD\s*=\s*"[^"]*"', 'PLUGIN_BUILD = "normalized"')
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try {
      return [System.BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($text))).Replace("-", "")
    } finally {
      $sha.Dispose()
    }
  } catch { return "" }
}
function Write-Dry([string]$text) { Write-Host ("[dry ] " + $text); Write-Log "DEBUG" "plan" $text "" }
function Write-Warn([string]$text) { $script:WarnCount++; Write-Host ("[warn] " + $text); Write-Log "WARN" "warn" $text "" }
function Write-Skip([string]$text) { Write-Host ("[skip] " + $text); Write-Log "DEBUG" "skip" $text "" }
# 1.5.14-fixed r2（D2）：Disable-DuplicatePlugins 调用移到 Install-SharedRuntime 成功之后（提交点后移），
# 失败回滚时不再动宿主插件目录。

# 写文件统一走显式编码：JSON/TOML/MD 一律 UTF-8 无 BOM（PS 5.1 的 Set-Content -Encoding UTF8 会带 BOM，
# 部分宿主的 JSON/TOML 解析器会因此失败）；.cmd 入口用系统 ANSI 代码页，避免中文路径被 ASCII 写成 '?'。
function Write-Utf8NoBom([string]$path, [string]$text) {
  $enc = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText($path, $text, $enc)
}
function Write-CmdFile([string]$path, [string]$text) {
  try {
    $cp = [Globalization.CultureInfo]::CurrentCulture.TextInfo.ANSICodePage
    $enc = [Text.Encoding]::GetEncoding($cp)
  } catch {
    $enc = [Text.Encoding]::Default
  }
  [IO.File]::WriteAllText($path, $text, $enc)
}
# PS 5.1 的管道式 ConvertTo-Json 会把单元素数组退化成对象；-InputObject 保证数组形态。
function ConvertTo-JsonText($obj, [int]$depth = 100) {
  return (ConvertTo-Json -InputObject $obj -Depth $depth)
}

# 1.4.6（复评 P2-1）：升级时修正明显落后的 per-agent 覆盖（例如旧版本留下的 1 条 / 1000 字）。
# 只提升低于新 profile 下限的项，不动用户其它自定义；-NoConfigFix 可关闭。
function Repair-StaleAgentParams {
  $cli = Join-Path $SharedRuntime "engine\cli.mjs"
  if (-not (Test-Path -LiteralPath $cli)) { return }
  $raw = & $NodeExe $cli config --json 2>$null
  if ($LASTEXITCODE -ne 0 -or -not $raw) {
    Write-Warn "读取 agent 参数失败，跳过旧覆盖修正"
    return
  }
  $cfg = $null
  try { $cfg = ($raw | Out-String) | ConvertFrom-Json } catch { return }
  if (-not $cfg -or -not $cfg.agents) { return }
  $changed = 0
  foreach ($prop in @($cfg.agents.PSObject.Properties)) {
    $agent = [string]$prop.Name
    $set = $prop.Value.set
    if (-not $set) { continue }
    $items = 0
    $budget = 0
    try { $items = [int](Get-PropValue $set "contextMaxItems") } catch {}
    try { $budget = [int](Get-PropValue $set "contextBudget") } catch {}
    if ($items -gt 0 -and $items -lt 3) {
      $payload = ConvertTo-JsonText @{ contextMaxItems = 5 }
      & $NodeExe $cli config --apply $payload --agent $agent 2>&1 | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Write-Ok ("修正 " + $agent + " 旧覆盖：contextMaxItems " + $items + " -> 5")
        $changed++
      }
    }
    if ($budget -gt 0 -and $budget -lt 1000) {
      $payload = ConvertTo-JsonText @{ contextBudget = 1000 }
      & $NodeExe $cli config --apply $payload --agent $agent 2>&1 | Out-Null
      if ($LASTEXITCODE -eq 0) {
        Write-Ok ("修正 " + $agent + " 旧覆盖：contextBudget " + $budget + " -> 1000")
        $changed++
      }
    }
  }
  if ($changed -eq 0) { Write-Skip "各 agent 覆盖已是最新，无需修正" }
}
function Get-PropValue($obj, [string]$name) {
  if ($null -eq $obj) { return $null }
  $p = $obj.PSObject.Properties[$name]
  if ($p) { return $p.Value }
  return $null
}

# ── GUI 进程更新：旧 GUI 是 detached 进程，重启宿主不会杀掉它；安装器负责替换 ──
$GuiPort = 8784
if ($Meta -and $Meta.defaults -and $Meta.defaults.guiPort) { $GuiPort = [int]$Meta.defaults.guiPort }
function Get-GuiHealth([int]$port) {
  try {
    # 用 node 探测（避免依赖 PowerShell 的 HTTP cmdlet；node 已在安装前校验）；带 1.5s 超时防挂起。
    $probe = 'fetch("http://127.0.0.1:' + $port + '/health",{signal:AbortSignal.timeout(1500)}).then(r=>r.json()).then(j=>{console.log(JSON.stringify(j));process.exit(0)}).catch(()=>process.exit(2))'
    $out = & $NodeExe -e $probe 2>$null
    if ($LASTEXITCODE -ne 0 -or -not $out) { return $null }
    return ($out | ConvertFrom-Json)
  } catch {
    return $null
  }
}
function Test-AgentMemoryGuiProcess([int]$procId) {
  # 1.5.14-fixed r2（D4）：PID 会被系统复用；必须确认命令行仍是 agent-memory GUI 才允许终止。
  # 无权限读取命令行（CommandLine 为空）时返回 false：宁可不杀，也不误杀无关进程。
  if ($procId -le 0) { return $false }
  try {
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $procId) -ErrorAction Stop
    if (-not $proc) { return $false }
    $cmd = [string]$proc.CommandLine
    if (-not $cmd) { return $false }
    # 1.5.14-fixed r2（GLM r2 复核 P2-1）：只认明确的 GUI 入口，删除“agent-memory + gui”宽匹配，
    # 避免命令行恰好含这两个词的无关进程（如编辑器打开 agent-memory/gui-notes.txt）被误杀。
    if ($cmd -match 'gui-server\.mjs') { return $true }
    if (($cmd -match 'cli\.mjs') -and ($cmd -match '(^|\s)gui(\s|$)')) { return $true }
    return $false
  } catch {
    return $false
  }
}
function Stop-OldGui([int]$port) {
  $health = Get-GuiHealth $port
  if (-not $health -or [string]$health.name -ne "agent-memory") { return $false }
  if ([string]$health.version -eq $RuntimeVersion -and $health.auth -ne $true) {
    Write-Skip ("GUI 已是 v" + $RuntimeVersion + "（" + $port + "），无需重启")
    return $false
  }
  $targetPid = 0
  $pidFile = Join-Path $HomeDir ".agent-memory\gui.pid"
  if (Test-Path -LiteralPath $pidFile) {
    try {
      $pj = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
      if ($pj -and $pj.pid) { $targetPid = [int]$pj.pid }
    } catch {}
  }
  if ($targetPid -and -not (Test-AgentMemoryGuiProcess $targetPid)) {
    Write-Warn ("gui.pid 中的 pid " + $targetPid + " 已不是 agent-memory GUI（PID 可能被复用），忽略该 pid")
    $targetPid = 0
  }
  if (-not $targetPid) {
    try {
      $conn = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction Stop | Select-Object -First 1
      $ownerPid = [int]$conn.OwningProcess
      if (Test-AgentMemoryGuiProcess $ownerPid) { $targetPid = $ownerPid }
      else { Write-Warn ("端口 " + $port + " 的监听进程 pid " + $ownerPid + " 不是 agent-memory GUI，不终止") }
    } catch {}
  }
  if (-not $targetPid) {
    Write-Warn ("发现旧 GUI（v" + $health.version + "）但找不到可确认的进程号；请手动关闭后重启宿主")
    return $false
  }
  try {
    Stop-Process -Id $targetPid -Force -ErrorAction Stop
    Write-Ok ("旧 GUI 已停止（v" + $health.version + "，pid " + $targetPid + "）")
  } catch {
    Write-Warn ("旧 GUI 停止失败（pid " + $targetPid + "）: " + $_.Exception.Message)
    return $false
  }
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 250
    if (-not (Get-GuiHealth $port)) { break }
  }
  return $true
}
function Write-GuiInstallLog([string]$note) {
  try {
    $dir = Join-Path $HomeDir ".agent-memory\logs"
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $file = Join-Path $dir "gui.log"
    $line = (Get-Date).ToString("o") + " install " + $note + "`r`n"
    [IO.File]::AppendAllText($file, $line, (New-Object Text.UTF8Encoding($false)))
  } catch {}
}

function Test-GuiPort([int]$port) {
  try {
    $client = New-Object System.Net.Sockets.TcpClient
    $iar = $client.BeginConnect("127.0.0.1", $port, $null, $null)
    if (-not $iar.AsyncWaitHandle.WaitOne(1200)) { try { $client.Close() } catch {}; return $false }
    $client.EndConnect($iar)
    $client.Close()
    return $true
  } catch {
    return $false
  }
}
function Start-NewGui([int]$port) {
  $guiScript = Join-Path $SharedRuntime "engine\gui-server.mjs"
  $cliScript = Join-Path $SharedRuntime "engine\cli.mjs"
  $dataRoot = Join-Path $HomeDir ".agent-memory"
  if (-not (Test-Path -LiteralPath $guiScript)) {
    Write-Warn ("GUI 脚本不存在: " + $guiScript)
    return $false
  }
  # 评审 P2-3：优先走 CLI（detached spawn + 健康检查 + 凭据），不随安装器控制台退出被回收。
  $started = $false
  if (Test-Path -LiteralPath $cliScript) {
    try {
      $out = & $NodeExe $cliScript gui --json --no-open --port ([string]$port) --data-dir $dataRoot --project $HomeDir 2>&1
      if ($LASTEXITCODE -eq 0) { $started = $true }
      Write-GuiInstallLog ("cli gui exit=" + $LASTEXITCODE + " started=" + $started)
    } catch {
      Write-GuiInstallLog ("cli gui failed: " + $_.Exception.Message)
    }
  }
  if (-not $started) {
    try {
      # 回退：独立进程启动，避免随安装器作业退出；默认免凭据、仅回环。
      # 1.4.7 四轮（评审 P1-3）：--project 用用户主目录，绝不能用安装包目录（否则 GUI 写入落错项目域）。
      $args = @(('"' + $guiScript + '"'), "--port", [string]$port, "--data-dir", ('"' + $dataRoot + '"'), "--project", ('"' + $HomeDir + '"'), "--no-auth")
      Start-Process -FilePath $NodeExe -ArgumentList $args -WorkingDirectory $SharedRuntime -WindowStyle Hidden | Out-Null
      Write-GuiInstallLog "fallback Start-Process $NodeExe --no-auth"
    } catch {
      Write-Warn ("GUI 启动失败: " + $_.Exception.Message)
      return $false
    }
  }
  for ($i = 0; $i -lt 60; $i++) {
    Start-Sleep -Milliseconds 250
    $h = Get-GuiHealth $port
    if ($h -and [string]$h.name -eq "agent-memory" -and [string]$h.version -eq $RuntimeVersion) {
      # 评审 P2-3：安装器退出前再确认一次存活，子进程被回收时这里能发现。
      Start-Sleep -Seconds 2
      $h2 = Get-GuiHealth $port
      if ($h2 -and [string]$h2.name -eq "agent-memory" -and [string]$h2.version -eq $RuntimeVersion) {
        Write-GuiInstallLog ("ready v" + $RuntimeVersion)
        Write-Ok ("GUI 已更新 -> v" + $RuntimeVersion + "（http://127.0.0.1:" + $port + "）")
        Write-Step "打开管理界面：memory gui（默认免凭据；仅回环）"
        return $true
      }
      Write-GuiInstallLog "health lost after 2s"
      Write-Warn "GUI 启动后在 2 秒内退出；请手动执行 memory gui（安装器日志已记录）"
      return $false
    }
    if (Test-GuiPort $port) {
      Write-GuiInstallLog ("port listening; health pending")
      Write-Ok ("GUI 已启动 -> http://127.0.0.1:" + $port + "（免凭据，仅回环）")
      return $true
    }
  }
  $final = Get-GuiHealth $port
  if ($final -and [string]$final.name -eq "agent-memory" -and [string]$final.version -eq $RuntimeVersion) {
    Write-GuiInstallLog ("ready after wait v" + $RuntimeVersion)
    Write-Ok ("GUI 已更新 -> v" + $RuntimeVersion + "（http://127.0.0.1:" + $port + "）")
    return $true
  }
  if (Test-GuiPort $port) {
    Write-GuiInstallLog "port listening after wait"
    Write-Ok ("GUI 已启动 -> http://127.0.0.1:" + $port + "（免凭据，仅回环）")
    return $true
  }
  Write-Warn ("GUI 未在预期时间内就绪；下次启动宿主时会自动拉起 v" + $RuntimeVersion + "，也可手动执行 memory gui")
  return $false
}

function ToUnix([string]$p) { return ($p -replace '\\', '/') }

# 插件源码：根目录 local-memory.ts 是唯一权威；仅当根文件缺失或没有 P0 注入代码时，
# 才回退 plugins/agent-local-memory。禁止用旧副本覆盖新根文件。
function Get-PluginSourceDir {
  $rootEntry = Join-Path $Pkg "local-memory.ts"
  if (Test-Path $rootEntry) {
    try {
      $text = [IO.File]::ReadAllText($rootEntry, [Text.Encoding]::UTF8)
      if ($text.Contains("[agent-memory-p0-rules]") -and $text.Contains("P0 铁律注入 system")) { return $Pkg }
    } catch {}
  }
  $nested = Join-Path $Pkg "plugins\agent-local-memory"
  if (Test-Path (Join-Path $nested "local-memory.ts")) { return $nested }
  return $Pkg
}

# 覆盖受 ACL 保护的 Loomy sidecar / loader 前，先恢复写权限（与适配器 Protect-File 对称）。
function Clear-Protection([string]$path) {
  if (-not (Test-Path $path)) { return }
  try {
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().Name
    & icacls $path /inheritance:e /grant:r ($me + ':(F)') /T /C /Q 2>&1 | Out-Null
    Get-ChildItem $path -Recurse -Force -ErrorAction SilentlyContinue | ForEach-Object {
      try { $_.IsReadOnly = $false } catch {}
    }
  } catch {}
}

# 安装后的 skill 不再依赖安装包：把占位符替换成真实路径。
function Write-SkillFile([string]$src, [string]$dir) {
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $text = [IO.File]::ReadAllText($src, [Text.Encoding]::UTF8)
  $text = $text.Replace('{包目录}', $SharedRuntime)
  $text = $text.Replace('{RUNTIME}', $SharedRuntime)
  $text = $text.Replace('{NODE}', $NodeExe)
  $govEntry = Join-Path $HomeDir ".agent-memory\bin\governance.cmd"
  $text = $text.Replace('{GOVERNANCE}', $govEntry)
  # 1.5.2：薄启动器与 SKILL 同目录分发，复制即用；缺 bin 时补写。
  $binDir = Join-Path $dir "bin"
  New-Item -ItemType Directory -Force -Path $binDir | Out-Null
  $launcher = Join-Path $SharedRuntime "skills\project-governance\bin\governance.mjs"
  if (Test-Path -LiteralPath $launcher) {
    Copy-Item -LiteralPath $launcher -Destination (Join-Path $binDir "governance.mjs") -Force
  }
  $enc = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText((Join-Path $dir "SKILL.md"), $text, $enc)
}

# 1.5.2：复制 local-memory.ts 后注入构建串（源码只写 dev；包内由 repack 注入）。
function Set-BuildString([string]$path) {
  if (-not (Test-Path -LiteralPath $path)) { return }
  try {
    $text = [IO.File]::ReadAllText($path, [Text.Encoding]::UTF8)
    $build = $RuntimeVersion + "-shard-" + (Get-Date).ToString("yyyyMMdd")
    $text = [regex]::Replace($text, 'PLUGIN_BUILD\s*=\s*"[^"]*"', 'PLUGIN_BUILD = "' + $build + '"')
    Write-Utf8NoBom $path $text
  } catch {
    Write-Warn ("构建串注入失败: " + $_.Exception.Message)
  }
}

function Copy-TreeResilient([string]$src, [string]$dst) {
  $failed = @()
  $srcFull = (Resolve-Path -LiteralPath $src).Path.TrimEnd('\')
  $files = Get-ChildItem -LiteralPath $srcFull -Recurse -File -Force -ErrorAction SilentlyContinue
  foreach ($f in $files) {
    $rel = $f.FullName.Substring($srcFull.Length).TrimStart('\')
    $target = Join-Path $dst $rel
    $dir = Split-Path $target -Parent
    try {
      if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
      if (Test-Path -LiteralPath $target) {
        $ti = Get-Item -LiteralPath $target -Force
        if ($ti.Length -eq $f.Length -and $ti.LastWriteTimeUtc -ge $f.LastWriteTimeUtc) { continue }
      }
      Copy-Item -LiteralPath $f.FullName -Destination $target -Force -ErrorAction Stop
    } catch {
      # Windows 允许重命名已加载的 DLL：先挪走旧文件，再写入新文件，下次加载即生效。
      try {
        $old = $target + ".old-" + (Get-Date -Format "yyyyMMddHHmmss")
        if (Test-Path -LiteralPath $target) { Move-Item -LiteralPath $target -Destination $old -Force -ErrorAction Stop }
        Copy-Item -LiteralPath $f.FullName -Destination $target -Force -ErrorAction Stop
      } catch {
        $failed += $rel
      }
    }
  }
  return $failed
}

function Stop-GuiForUpgrade {
  # 1.5.14-fixed r2（D4）：按 gui.pid 终止前先校验该 PID 仍是 agent-memory GUI，避免 PID 复用误杀无关进程。
  $pidFile = Join-Path $HomeDir ".agent-memory\gui.pid"
  if (-not (Test-Path -LiteralPath $pidFile)) { return }
  $targetPid = 0
  try {
    $j = Get-Content -LiteralPath $pidFile -Raw | ConvertFrom-Json
    if ($j -and $j.pid) { $targetPid = [int]$j.pid }
  } catch {}
  if (-not $targetPid) { return }
  if (-not (Test-AgentMemoryGuiProcess $targetPid)) {
    Write-Skip ("gui.pid 中的 pid " + $targetPid + " 已不是 agent-memory GUI（PID 可能被复用），不终止该进程")
    return
  }
  try {
    Stop-Process -Id $targetPid -Force -ErrorAction Stop
    Write-Ok ("已停止旧 GUI（pid " + $targetPid + "），释放 onnxruntime.dll 占用")
    Start-Sleep -Milliseconds 800
  } catch {
    # 进程已退出或无权限：继续，复制阶段会做重命名/跳过容错
  }
}

function Get-HostProcesses {
  $names = @("opencode", "opencode-cli", "opencode-desktop", "OpenCode")
  return @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $names -contains $_.ProcessName })
}

function Stop-HostProcesses {
  $procs = Get-HostProcesses
  if ($procs.Count -eq 0) { return }
  # 1.4.6 修复（评审 P2-2）：先温和关闭（CloseMainWindow），最多等 5 秒，再对残留强杀。
  foreach ($p in $procs) {
    try { [void]$p.CloseMainWindow() } catch {}
  }
  for ($i = 0; $i -lt 20; $i++) {
    Start-Sleep -Milliseconds 250
    if ((Get-HostProcesses).Count -eq 0) { break }
  }
  $left = Get-HostProcesses
  foreach ($p in $left) {
    try {
      Stop-Process -Id $p.Id -Force -ErrorAction Stop
      Write-Ok ("已强制关闭 " + $p.ProcessName + "（pid " + $p.Id + "，温和关闭超时）")
    } catch {
      Write-Warn ("关闭 " + $p.ProcessName + "（pid " + $p.Id + "）失败: " + $_.Exception.Message)
    }
  }
  if ($left.Count -gt 0) { Start-Sleep -Milliseconds 800 }
}

function Restore-RuntimeBackup {
  # 1.5.14-fixed r2（D1）：按备份清单完整回滚——
  # ① 代码目录（engine/gui/skills/adapters/tests/tools/licenses）先清空本次内容再还原，新版新增文件随之一并清除；
  # ② 根文件还原，并清掉本次新增的包根文件（排除 gui.pid/opts.json/备份/日志等状态文件）；
  # ③ runtime\node-run.cmd 与 system-node.json 还原旧值，原来没有的新标记清除；
  # ④ 首次安装（备份时运行时不存在）失败则直接移除新建目录。
  if (-not $script:LastBackupPath -or -not (Test-Path -LiteralPath $script:LastBackupPath)) { return $false }
  $bak = $script:LastBackupPath
  try {
    $meta = $null
    $metaPath = Join-Path $bak "_meta.json"
    if (Test-Path -LiteralPath $metaPath) {
      try { $meta = Get-Content -LiteralPath $metaPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
    }
    if ($meta -and $meta.freshInstall -eq $true) {
      try {
        if (Test-Path -LiteralPath $SharedRuntime) { [System.IO.Directory]::Delete($SharedRuntime, $true) }
        $script:RuntimeRestored = $true
        Write-Ok ("已回滚（清掉首次安装的运行时）-> " + $bak)
        return $true
      } catch {
        Write-Warn ("首次安装回滚未能清掉运行时目录（可能被占用）: " + $SharedRuntime + " :: " + $_.Exception.Message)
        return $false
      }
    }
    $codeDirs = @("engine", "gui", "skills", "adapters", "tests", "tools", "licenses")
    $rootFiles = @("local-memory.ts", "package.json", "project-meta.json", "install.ps1", "uninstall.ps1", ("REVIEW-" + $RuntimeVersion + ".md"))
    $runtimeFiles = @()
    if ($meta) {
      $codeDirs = @($meta.dirs | ForEach-Object { [string]$_ })
      $rootFiles = @($meta.rootFiles | ForEach-Object { [string]$_ })
      $runtimeFiles = @($meta.runtimeFiles | ForEach-Object { [string]$_ })
    }
    foreach ($sub in $codeDirs) {
      $from = Join-Path $bak $sub
      if (-not (Test-Path -LiteralPath $from)) { continue }
      $to = Join-Path $SharedRuntime $sub
      if (Test-Path -LiteralPath $to) {
        try {
          Get-ChildItem -LiteralPath $to -Force -ErrorAction SilentlyContinue | ForEach-Object {
            try {
              if ($_.PSIsContainer) { [System.IO.Directory]::Delete($_.FullName, $true) }
              else { [System.IO.File]::Delete($_.FullName) }
            } catch {}
          }
        } catch {}
      }
      if (-not (Test-Path -LiteralPath $to)) { New-Item -ItemType Directory -Force -Path $to | Out-Null }
      # 复制目录内容，不能把目录本身复制进去（否则变成 engine\engine）。
      # 1.5.14-fixed r2（GLM r2 复核 P3）：用 -Force 枚举，隐藏文件（.xxx）也一并还原。
      Get-ChildItem -LiteralPath $from -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $to -Recurse -Force
      }
    }
    foreach ($name in $rootFiles) {
      $from = Join-Path $bak $name
      if (Test-Path -LiteralPath $from) { Copy-Item -LiteralPath $from (Join-Path $SharedRuntime $name) -Force }
    }
    $keep = @{}
    foreach ($n in $rootFiles) { $keep[$n.ToLowerInvariant()] = $true }
    $stateAllow = @("gui.pid", "opts.json")
    $pkgTop = @{}
    try {
      Get-ChildItem -LiteralPath $Pkg -File -Force -ErrorAction SilentlyContinue | ForEach-Object { $pkgTop[$_.Name.ToLowerInvariant()] = $true }
    } catch {}
    # 1.5.14-fixed r2（GLM r2 复核 P3）：固定清单覆盖包内全部根文件（含源码仓 scripts/ 下的 install.cmd/install.sh），
    # 回滚时删除“本次新增且备份清单里没有”的根文件，保证源码仓安装失败也完全回到原状。
    foreach ($extra in @(
        "local-memory.ts", "package.json", "project-meta.json", "package-lock.json", "runtime.json", "SBOM.json", "THIRD-PARTY-NOTICES.md",
        "install.ps1", "install.sh", "install.cmd", "uninstall.ps1", "README.md", "README.en.md", "BLUEPRINT.md", "CHANGELOG.md",
        "VERSIONING.md", "LICENSE", "1.4.8-ACCEPTANCE.md", "consistency.json", ("REVIEW-" + $RuntimeVersion + ".md"),
        "memory.cmd", "start-gui.cmd", "start-mcp-http.cmd", "memory.sh", "start-gui.sh", "linux-setup.sh"
      )) { $pkgTop[$extra.ToLowerInvariant()] = $true }
    try {
      foreach ($f in @(Get-ChildItem -LiteralPath $SharedRuntime -File -Force -ErrorAction SilentlyContinue)) {
        $key = $f.Name.ToLowerInvariant()
        if ($keep.ContainsKey($key)) { continue }
        if ($stateAllow -contains $f.Name) { continue }
        if ($f.Name -match '\.bak-' -or $f.Name -match '\.log$') { continue }
        if (-not $pkgTop.ContainsKey($key)) { continue }
        try { [System.IO.File]::Delete($f.FullName) } catch {}
      }
    } catch {}
    $rtDir = Join-Path $SharedRuntime "runtime"
    if (-not (Test-Path -LiteralPath $rtDir)) { New-Item -ItemType Directory -Force -Path $rtDir | Out-Null }
    $rtBak = Join-Path $bak "_runtime"
    foreach ($name in @("node-run.cmd", "system-node.json")) {
      $had = ($runtimeFiles -contains $name) -and (Test-Path -LiteralPath (Join-Path $rtBak $name))
      $dst = Join-Path $rtDir $name
      if ($had) {
        Copy-Item -LiteralPath (Join-Path $rtBak $name) -Destination $dst -Force
      } elseif ($meta -and (Test-Path -LiteralPath $dst)) {
        # 仅当备份清单可用（说明是本次安装写入的新标记）才清除；无清单的旧备份不动。
        try { [System.IO.File]::Delete($dst) } catch {}
      }
    }
    $script:RuntimeRestored = $true
    Write-Ok ("已回滚运行时 -> " + $bak)
    return $true
  } catch {
    Write-Warn ("回滚失败: " + $_.Exception.Message)
    return $false
  }
}

# 安装时 OpenCode 会占用 onnxruntime.dll。不能等用户手动处理：
# 交互时让用户选「自动关闭并继续」或「停止并回滚」；-Yes 自动关闭；-NoCloseHost 直接停止。
function Ask-CloseHost {
  # 显式允许宿主运行时继续：不杀进程，锁定文件走重命名/跳过 + pending。
  if ($AllowRunningHost -and -not $NoCloseHost) {
    Write-Warn "AllowRunningHost：宿主正在运行；不关闭进程，锁定文件将跳过并记录 pending"
    return $true
  }
  # 安装 Codex/WorkBuddy/Pi/Loomy 时通常不应被当前 OpenCode 进程误挡；
  # 1.5.14-fixed r2（D5）：但共享运行时可能正位于 OpenCode 插件目录（或包本身在 plugins 目录），
  # 此时复制 node_modules 会撞 onnxruntime.dll 占用，仍必须检查并处理 OpenCode 进程。
  $runtimeInOpenCode = $false
  try {
    $ocPrefix = [IO.Path]::GetFullPath((Join-Path $HomeDir ".config\opencode\plugins")).TrimEnd('\') + '\'
    $rtFull = [IO.Path]::GetFullPath($SharedRuntime)
    $runtimeInOpenCode = $rtFull.StartsWith($ocPrefix, [StringComparison]::OrdinalIgnoreCase)
  } catch {}
  $needsOpenCodeCheck = ($Target -in @("opencode", "all")) -or $runtimeInOpenCode
  if (-not $needsOpenCodeCheck) {
    try {
      $pkgFull = [IO.Path]::GetFullPath($Pkg)
      $ocPrefix2 = [IO.Path]::GetFullPath((Join-Path $HomeDir ".config\opencode\plugins")).TrimEnd('\') + '\'
      if ($pkgFull.StartsWith($ocPrefix2, [StringComparison]::OrdinalIgnoreCase)) { $needsOpenCodeCheck = $true }
    } catch {}
  }
  if (-not $needsOpenCodeCheck) { return $true }
  $procs = Get-HostProcesses
  if ($procs.Count -eq 0) { return $true }
  if ($NoCloseHost) {
    Write-Warn ("检测到 " + $procs.Count + " 个 OpenCode 进程；-NoCloseHost 指定不自动关闭，停止安装")
    return $false
  }
  if ($Yes -or $script:AutoDefaults) {
    if (-not $CloseHost) {
      # 评审 P2-2：无人值守默认不再强杀宿主，避免丢失未保存内容。
      Write-Warn "检测到 OpenCode 正在运行；-Yes 默认不强制关闭（防止未保存内容丢失）"
      Write-Warn "请先保存并关闭 OpenCode，或在交互模式选择关闭，或显式加 -CloseHost。"
      return $false
    }
    Write-Warn "检测到 OpenCode 正在运行；-CloseHost 已显式允许关闭，先温和关闭后继续"
    Stop-HostProcesses
    return $true
  }
  Write-Host ""
  Write-Host "检测到 OpenCode 正在运行，它占用 onnxruntime.dll，无法安全替换。"
  # 1.4.7：优先弹窗告知（用户点「是」=关闭继续；点「否」=停止安装，尚未修改任何文件）；无桌面会话回退控制台选择。
  try {
    Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
    $choice = [System.Windows.Forms.MessageBox]::Show(
      "检测到 OpenCode 正在运行（占用 onnxruntime.dll，无法安全替换）。`n`n【是】= 自动关闭 OpenCode 并继续安装（请先保存工作）`n【否】= 停止安装（尚未修改任何文件，回滚）",
      "agent-memory 安装器",
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Warning,
      [System.Windows.Forms.MessageBoxDefaultButton]::Button2)
    if ($choice -eq [System.Windows.Forms.DialogResult]::No) {
      Write-Warn "已选择不关闭：安装停止（尚未修改任何文件，回滚）。关闭 OpenCode 后重新运行 install.ps1"
      return $false
    }
    Write-Ok "已确认关闭 OpenCode，先温和关闭后继续安装"
    Stop-HostProcesses
    return $true
  } catch {
    Write-Host "  1) 自动关闭 OpenCode，安装继续（请在独立 PowerShell 窗口运行，否则本会话会中断）"
    Write-Host "  2) 手动关闭，安装停止（尚未修改任何文件），下次关闭 OpenCode 后再装"
    $ans = Read-Host "请选择 [1/2]（默认 1）"
    if ($ans -eq "2") { return $false }
    Stop-HostProcesses
    return $true
  }
}

function Install-SharedRuntime([switch]$WithPlugin) {
  if ($DryRun) {
    Write-Dry ("安装共享运行时 -> " + $SharedRuntime)
    Write-Dry ("覆盖前备份到 ~/.config/agent-local-memory/backups/runtime-<时间戳>")
    if ($WithPlugin) { Write-Dry ("复制 OpenCode 插件 -> " + $SharedRuntime) }
    return
  }
  # 1.5.11：复制前交付预检（installer 模式容忍上次 data-repair-needed 以便重试）
  $DeliveryPre = Join-Path $Pkg "tools\delivery-governance-check.mjs"
  if (Test-Path -LiteralPath $DeliveryPre) {
    & $NodeExe $DeliveryPre --installer --precopy --home $HomeDir | Out-Host
    if ($LASTEXITCODE -ne 0) { throw "交付预检失败：包完整性/版本/关键工具不满足，安装中止（零写盘）" }
    Write-Ok "交付预检（复制前）通过"
  } else {
    Write-Warn "缺少 tools\delivery-governance-check.mjs，跳过复制前交付预检"
  }
  # 1.4.6：在备份/复制之前检测 OpenCode 占用。选 2 时不修改任何文件，直接停止；
  # 这样即使回滚不可用，也不会留下半新半旧的运行时。
  if (-not (Ask-CloseHost)) {
    Write-Warn "安装已停止（尚未修改任何文件）。下次关闭 OpenCode 后重新运行 install.ps1"
    exit 1
  }
  # 复制前先停 GUI，释放 onnxruntime.dll；停不下来时复制阶段会重命名/跳过。
  Stop-GuiForUpgrade
  # 1.4.4 评审修复（P2-7）：覆盖前先把现有代码备份到 backups/runtime-<时间戳>；
  # 1.5.14-fixed r2（D1）：备份范围 = 清单内非二进制代码目录（engine/gui/skills/adapters/tests/tools/licenses）
  # + 运行时根文件 + runtime\node-run.cmd / system-node.json 标记；不复制 models/node_modules/runtime 大项。
  # 写入 _meta.json 供 Restore-RuntimeBackup 精确还原并清除新版新增文件。
  if ($Pkg -ne $SharedRuntime) {
    try {
      $bakRoot = Join-Path $HomeDir ".config\agent-local-memory\backups"
      $bak = Join-Path $bakRoot ("runtime-" + (Get-Date -Format "yyyyMMdd-HHmmss"))
      $runtimeExisted = Test-Path -LiteralPath $SharedRuntime
      New-Item -ItemType Directory -Force -Path $bak | Out-Null
      $script:LastBackupPath = $bak
      if (-not $runtimeExisted) {
        $metaFresh = [pscustomobject]@{
          schema       = 1
          freshInstall = $true
          createdAt    = (Get-Date).ToString("o")
          version      = $RuntimeVersion
          releaseLabel = $ReleaseLabel
          dirs         = @()
          rootFiles    = @()
          runtimeFiles = @()
        }
        Write-Utf8NoBom (Join-Path $bak "_meta.json") (ConvertTo-JsonText $metaFresh)
      } else {
        $backupDirs = @("engine", "gui", "skills", "adapters", "tests", "tools", "licenses")
        $backedDirs = @()
        foreach ($sub in $backupDirs) {
          $from = Join-Path $SharedRuntime $sub
          if (Test-Path -LiteralPath $from) {
            Copy-Item -LiteralPath $from (Join-Path $bak $sub) -Recurse -Force
            $backedDirs += $sub
          }
        }
        $backedRootFiles = @()
        $stateNames = @("gui.pid", "opts.json")
        foreach ($f in @(Get-ChildItem -LiteralPath $SharedRuntime -File -Force -ErrorAction SilentlyContinue)) {
          if ($stateNames -contains $f.Name) { continue }
          if ($f.Name -match '\.bak-' -or $f.Name -match '\.log$') { continue }
          Copy-Item -LiteralPath $f.FullName -Destination (Join-Path $bak $f.Name) -Force
          $backedRootFiles += $f.Name
        }
        $backedRuntimeFiles = @()
        $rtBak = Join-Path $bak "_runtime"
        foreach ($name in @("node-run.cmd", "system-node.json")) {
          $srcRt = Join-Path $SharedRuntime ("runtime\" + $name)
          if (Test-Path -LiteralPath $srcRt) {
            New-Item -ItemType Directory -Force -Path $rtBak | Out-Null
            Copy-Item -LiteralPath $srcRt -Destination (Join-Path $rtBak $name) -Force
            $backedRuntimeFiles += $name
          }
        }
        $metaObj = [pscustomobject]@{
          schema       = 1
          freshInstall = $false
          createdAt    = (Get-Date).ToString("o")
          version      = $RuntimeVersion
          releaseLabel = $ReleaseLabel
          dirs         = @($backedDirs)
          rootFiles    = @($backedRootFiles)
          runtimeFiles = @($backedRuntimeFiles)
        }
        Write-Utf8NoBom (Join-Path $bak "_meta.json") (ConvertTo-JsonText $metaObj)
      }
      Write-Log "INFO" "runtime.backup" "升级前备份" $bak
      Write-Ok ("运行时已备份 -> " + $bak + "（回滚：把该目录内容复制回 " + $SharedRuntime + "）")
      # 只保留最近 3 份运行时备份，避免每次升级无限堆积。
      try {
        $old = Get-ChildItem -LiteralPath $bakRoot -Directory -Force -ErrorAction SilentlyContinue |
          Where-Object { $_.Name -like "runtime-*" } |
          Sort-Object Name -Descending |
          Select-Object -Skip 3
        foreach ($d in $old) {
          try { [System.IO.Directory]::Delete($d.FullName, $true) } catch {}
        }
      } catch {}
    } catch {
      # 评审 P2-9：备份失败默认中止——没有回滚点时继续覆盖，中断即半新半旧无法恢复。
      if ($AllowNoBackup) {
        Write-Warn ("运行时备份失败（已按 -AllowNoBackup 继续，将无回滚点）: " + $_.Exception.Message)
      } else {
        throw ("运行时备份失败，已中止安装（如需无备份继续，显式加 -AllowNoBackup）: " + $_.Exception.Message)
      }
    }
  }
  $script:InRuntimeInstall = $true
  $script:RuntimeRestored = $false
  # 安装清单唯一事实源：tools/install-manifest.json（包/运行时/源码仓共用）。
  # 新增或删除运行时要复制的目录/文件，先改清单，安装器、自检、门禁、沙盘自动跟随。
  $InstallManifest = $null
  $ManifestPath = Join-Path $Pkg "tools\install-manifest.json"
  if (Test-Path -LiteralPath $ManifestPath) {
    try {
      $InstallManifest = Get-Content -LiteralPath $ManifestPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
      Write-Warn ("安装清单解析失败，使用内置清单: " + $_.Exception.Message)
    }
  }
  $InstallDirs = @("engine", "gui", "models", "node_modules", "skills", "adapters", "tests", "tools")
  if ($InstallManifest -and $InstallManifest.dirs) { $InstallDirs = @($InstallManifest.dirs) }
  $InstallFiles = @("install.ps1", "uninstall.ps1", "project-meta.json", "README.md", "BLUEPRINT.md", "CHANGELOG.md", "VERSIONING.md", "LICENSE", "1.4.8-ACCEPTANCE.md", ("REVIEW-" + $RuntimeVersion + ".md"))
  if ($InstallManifest -and $InstallManifest.files) {
    $InstallFiles = @($InstallManifest.files | ForEach-Object { ([string]$_).Replace("{{version}}", $RuntimeVersion) })
  }
  $OptionalFiles = @("install.sh", "memory.sh", "start-gui.sh", "linux-setup.sh", "start-mcp-http.cmd")
  if ($InstallManifest -and $InstallManifest.optionalFiles) {
    $OptionalFiles = @($InstallManifest.optionalFiles | ForEach-Object { ([string]$_).Replace("{{version}}", $RuntimeVersion) })
  }
  $CleanupDirs = @(".test-sandbox")
  if ($InstallManifest -and $InstallManifest.cleanup) { $CleanupDirs = @($InstallManifest.cleanup) }
  # 入口、运行时自检项、Loomy 路径同样以清单为唯一事实源；清单缺失才用内置默认。
  $InstallEntrypoints = @("memory.cmd", "start-gui.cmd", "start-mcp-http.cmd")
  if ($InstallManifest -and $InstallManifest.entrypoints) { $InstallEntrypoints = @($InstallManifest.entrypoints) }
  $InstallRuntimeChecks = @("tools/change-gate.mjs", "tools/selfcheck-package.mjs", "tools/install-manifest.json", ("REVIEW-" + $RuntimeVersion + ".md"))
  if ($InstallManifest -and $InstallManifest.runtimeChecks) {
    $InstallRuntimeChecks = @($InstallManifest.runtimeChecks | ForEach-Object { ([string]$_).Replace("{{version}}", $RuntimeVersion) })
  }
  $LoomyShimRel = "adapters/loomy/agent-memory-loomy.mjs"
  $LoomyPluginRel = "adapters/loomy/plugin/agent-memory-loomy.mjs"
  if ($InstallManifest -and $InstallManifest.loomyShim) { $LoomyShimRel = [string]$InstallManifest.loomyShim }
  if ($InstallManifest -and $InstallManifest.loomyPlugin) { $LoomyPluginRel = [string]$InstallManifest.loomyPlugin }
  foreach ($junk in $CleanupDirs) {
    $junkPath = Join-Path $SharedRuntime $junk
    if (Test-Path -LiteralPath $junkPath) {
      try { [IO.Directory]::Delete($junkPath, $true) } catch {}
    }
  }
  # 1.5.11-fixed：Node 选择落地。系统模式跳过 runtime 复制并写 marker/wrapper；包内模式清 marker。
  $RuntimeDir = Join-Path $SharedRuntime "runtime"
  New-Item -ItemType Directory -Force -Path $RuntimeDir | Out-Null
  $NodeRunCmd = Join-Path $RuntimeDir "node-run.cmd"
  $SystemNodeMarker = Join-Path $RuntimeDir "system-node.json"
  if ($UsingSystemNode) {
    $markerObj = [pscustomobject]@{
      mode       = "system"
      path       = $SystemNodePath
      version    = [string]$SystemNodeVersion
      minVersion = "22.5.0"
      recordedAt = (Get-Date).ToString("o")
    }
    Write-Utf8NoBom $SystemNodeMarker (ConvertTo-JsonText $markerObj)
    $nodeRunText = "@echo off`r`n`"$SystemNodePath`" %*`r`n"
    Write-CmdFile $NodeRunCmd $nodeRunText
    Write-Log "INFO" "node.system" ("使用系统 Node " + $SystemNodeVersion + " -> " + $SystemNodePath) $SharedRuntime
  } else {
    if (Test-Path -LiteralPath $SystemNodeMarker) { [IO.File]::Delete($SystemNodeMarker) }
    $nodeRunText = "@echo off`r`n`"%~dp0win32-x64\node.exe`" %*`r`n"
    Write-CmdFile $NodeRunCmd $nodeRunText
    Write-Log "INFO" "node.bundled" ("使用包内 Node -> " + $BundledNode) $SharedRuntime
  }
  # tools/ 随运行时安装：保证“从运行时再安装/自检”不依赖源码仓。
  foreach ($sub in $InstallDirs) {
    $src = Join-Path $Pkg $sub
    if (-not (Test-Path $src)) { continue }
    if ($Pkg -eq $SharedRuntime) { continue }
    if ($sub -eq "runtime" -and $UsingSystemNode) {
      Write-Log "INFO" "runtime.skip" "系统 Node 模式：跳过复制包内 runtime（保留 marker）" $SharedRuntime
      continue
    }
    $dst = Join-Path $SharedRuntime $sub
    # 运行中的 OpenCode 会占用 onnxruntime.dll；关键文件齐全就保留，避免升级失败。
    # 不完整时继续复制补齐，避免新机器/半途失败留下坏运行时。
    $complete = $false
    if ($sub -eq "models") {
      $complete = Test-Path (Join-Path $dst "bge-small-zh-v1.5\onnx\model_quantized.onnx")
    } elseif ($sub -eq "node_modules") {
      $complete = Test-Path (Join-Path $dst "onnxruntime-node\dist\ort-bundle.cjs")
    } elseif ($sub -eq "runtime") {
      # 运行时 node.exe 可能正被 GUI/hook 占用；已完整时保留，升级不冒锁定风险。
      $complete = Test-Path (Join-Path $dst "win32-x64\node.exe")
    }
    if (($sub -eq "models" -or $sub -eq "node_modules" -or $sub -eq "runtime") -and $complete) {
      Write-Log "INFO" "runtime.skip" ($sub + " 已完整，跳过覆盖") $dst
      continue
    }
    # 复制 node_modules 前先处理 OpenCode 占用：交互选择自动关闭/停止回滚。-Yes 自动关闭。
    if ($sub -eq "node_modules") {
      if (-not (Ask-CloseHost)) {
        Restore-RuntimeBackup | Out-Null
        throw "已停止安装：请关闭 OpenCode 后重新运行 install.ps1"
      }
    }
    New-Item -ItemType Directory -Force -Path $dst | Out-Null
    if ($sub -eq "adapters") { Clear-Protection (Join-Path $dst "loomy") }
    $failed = @()
    if ($sub -eq "node_modules" -or $sub -eq "models" -or $sub -eq "runtime") {
      # 二进制目录逐文件复制：被占用时先重命名旧文件，仍失败则跳过并记录，不整体中断安装。
      $failed = @(Copy-TreeResilient $src $dst | Where-Object { $_ })
    } else {
      try {
        Copy-Item (Join-Path $src "*") $dst -Recurse -Force -ErrorAction Stop
      } catch {
        $failed = @(Copy-TreeResilient $src $dst | Where-Object { $_ })
      }
    }
    if ($failed.Count -gt 0 -and $sub -eq "node_modules") {
      # 仍有占用：再给一次选择（通常是 OpenCode 子进程或刚重启的宿主）。
      if (-not (Ask-CloseHost)) {
        Restore-RuntimeBackup | Out-Null
        throw "已停止安装：请关闭 OpenCode 后重新运行 install.ps1"
      }
      $failed = @(Copy-TreeResilient $src $dst | Where-Object { $_ })
    }
    if ($failed.Count -gt 0) {
      foreach ($rel in $failed) { $script:PendingReplace += ($sub + "\" + $rel) }
      Write-Warn ("有 " + $failed.Count + " 个文件被占用，已跳过（重启宿主后重跑安装器可补齐）: " + (($failed | Select-Object -First 5) -join ", "))
    }
  }
  # 评审 P2-2：Loomy 实现只保留 plugin 一份；根入口必须重写为转发垫片。
  # 旧安装或 ACL 只读可能让复制跳过根入口，这里无条件归一，避免两份实现漂移。
  $loomyImpl = Join-Path $SharedRuntime ($LoomyPluginRel -replace '/', '\')
  $loomyShim = Join-Path $SharedRuntime ($LoomyShimRel -replace '/', '\')
  if (($Pkg -ne $SharedRuntime) -and (Test-Path -LiteralPath $loomyImpl)) {
    try {
      if (Test-Path -LiteralPath $loomyShim) {
        try {
          $loomyItem = Get-Item -LiteralPath $loomyShim -Force
          $loomyItem.IsReadOnly = $false
        } catch {}
        Clear-Protection $loomyShim
      }
      $shimText = "// 兼容入口：Loomy V1 适配器的实现只有一份，放在 ./plugin/agent-memory-loomy.mjs`r`n// （安装器实际复制到运行时的就是该文件）。这里只做 re-export，避免两份实现漂移。`r`nexport { default } from `"./plugin/agent-memory-loomy.mjs`";`r`n"
      Write-Utf8NoBom $loomyShim $shimText
      Write-Ok "Loomy 根入口已归一为转发垫片"
    } catch {
      Write-Warn ("Loomy 根入口归一失败: " + $_.Exception.Message)
    }
  }
  if ($Pkg -ne $SharedRuntime) {
    # 插件目录的 package.json 带 main/exports（OpenCode 2.x 目录发现依赖它）；
    # 包根 manifest 只作兜底，不能覆盖插件 manifest。
    $manifestSrc = Join-Path (Get-PluginSourceDir) "package.json"
    if (-not (Test-Path $manifestSrc)) { $manifestSrc = Join-Path $Pkg "package.json" }
    Copy-Item -LiteralPath $manifestSrc (Join-Path $SharedRuntime "package.json") -Force
    # 版本唯一来源是 project-meta.json；运行时 package.json 的 version 从它同步，避免两处漂移。
    try {
      $pkgPath = Join-Path $SharedRuntime "package.json"
      if (Test-Path -LiteralPath $pkgPath) {
        $pkgText = [IO.File]::ReadAllText($pkgPath, [Text.Encoding]::UTF8)
        $pkgText = $pkgText -replace '"version"\s*:\s*"[^"]*"', ('"version": "' + $RuntimeVersion + '"')
        Write-Utf8NoBom $pkgPath $pkgText
      }
    } catch {
      Write-Warn ("同步运行时 package.json 版本失败: " + $_.Exception.Message)
    }
  }
  # 安装包删除后仍可查文档、重装/补装其他宿主：把安装器、自检清单与说明一起放进运行时。
  # 兼容三种布局：zip 包根 / 源码仓 programfiles 包 / 从运行时重装。
  $repoDocs = Join-Path (Split-Path (Split-Path $Pkg -Parent) -Parent) "docs"
  $repoScripts = Join-Path (Split-Path (Split-Path $Pkg -Parent) -Parent) "scripts"
  foreach ($doc in @($InstallFiles + $OptionalFiles)) {
    $candidates = @(
      (Join-Path $Pkg $doc),
      (Join-Path $Pkg ("scripts\" + $doc)),
      (Join-Path $Pkg ("docs\" + $doc)),
      (Join-Path (Split-Path $Pkg -Parent) ("docs\" + $doc)),
      (Join-Path (Split-Path $Pkg -Parent) ("scripts\" + $doc)),
      (Join-Path $repoDocs $doc),
      (Join-Path $repoScripts $doc),
      (Join-Path $PSScriptRoot $doc),
      (Join-Path (Split-Path $PSScriptRoot -Parent) ("docs\" + $doc))
    )
    $srcDoc = $null
    # 1.5.14-fixed r2：源码仓布局下根 README 使用版本化终稿（docs\<version>-README-中文.md / -README.en.md），
    # 与 repack 的包根 README 命名对齐，避免 D9 清单校验误报 README.en.md 缺失。
    $versionedDoc = $null
    if ($doc -eq "README.md") { $versionedDoc = Join-Path $repoDocs ($RuntimeVersion + "-README-中文.md") }
    elseif ($doc -eq "README.en.md") { $versionedDoc = Join-Path $repoDocs ($RuntimeVersion + "-README.en.md") }
    if ($versionedDoc -and (Test-Path -LiteralPath $versionedDoc)) { $srcDoc = $versionedDoc }
    if (-not $srcDoc) {
      foreach ($c in $candidates) {
        if (Test-Path -LiteralPath $c) { $srcDoc = $c; break }
      }
    }
    if ($srcDoc -and ($Pkg -ne $SharedRuntime)) {
      $docDst = Join-Path $SharedRuntime $doc
      New-Item -ItemType Directory -Force -Path (Split-Path $docDst) | Out-Null
      Copy-Item -LiteralPath $srcDoc $docDst -Force
    }
  }
  # 1.5.14：docs/PLAN.md 统一改名为 BLUEPRINT.md；新文档已复制时清理运行时旧副本，避免包外旧文件告警与旧文档残留。
  $legacyPlanDoc = Join-Path $SharedRuntime "PLAN.md"
  $newBlueprintDoc = Join-Path $SharedRuntime "BLUEPRINT.md"
  if ((Test-Path -LiteralPath $legacyPlanDoc) -and (Test-Path -LiteralPath $newBlueprintDoc)) {
    try { [IO.File]::Delete($legacyPlanDoc); Write-Ok "已清理旧版运行时 PLAN.md（由 BLUEPRINT.md 取代）" } catch { Write-Warn ("旧版运行时 PLAN.md 清理失败: " + $_.Exception.Message) }
  }
  $bundleSrc = Join-Path $Pkg "node_modules\onnxruntime-node\dist\ort-bundle.cjs"
  if (Test-Path $bundleSrc) {
    try {
      $bundleDst = Join-Path $SharedRuntime "node_modules\onnxruntime-node\dist"
      New-Item -ItemType Directory -Force -Path $bundleDst | Out-Null
      Copy-Item -LiteralPath $bundleSrc $bundleDst -Force
      Write-Ok "向量 bundle -> $bundleDst\ort-bundle.cjs"
    } catch {
      Write-Warn ("向量 bundle 复制失败: " + $_.Exception.Message)
    }
  }
  if ($WithPlugin) {
    $pluginSrc = Get-PluginSourceDir
    if ($pluginSrc -ne $SharedRuntime) {
      # 只复制插件入口；package.json 保留运行时根包的（引擎依赖/版本来源）。
      $pluginEntry = Join-Path $pluginSrc "local-memory.ts"
      if (Test-Path $pluginEntry) { Copy-Item -LiteralPath $pluginEntry (Join-Path $SharedRuntime "local-memory.ts") -Force }
      Set-BuildString (Join-Path $SharedRuntime "local-memory.ts")
    }
  }
  # 1.5.14-fixed r2：源码仓 local-memory.ts 只写 dev；无论目标宿主是否含 OpenCode，
  # 运行时根入口都必须注入构建串，否则 Codex/WorkBuddy/Pi/Loomy 目标收尾 change-gate --post-install 会报 dev。
  if ($Pkg -ne $SharedRuntime) {
    $rtEntry = Join-Path $SharedRuntime "local-memory.ts"
    if (Test-Path -LiteralPath $rtEntry) { Set-BuildString $rtEntry }
  }
  # 1.5.11：复制后先做包完整性/交付校验，再做 WAL 数据校验；全通过才允许后续写宿主配置。
  $DeliveryPost = Join-Path $SharedRuntime "tools\delivery-governance-check.mjs"
  if (Test-Path -LiteralPath $DeliveryPost) {
    & $NodeExe $DeliveryPost --package $SharedRuntime --installer | Out-Host
    if ($LASTEXITCODE -ne 0) {
      Restore-RuntimeBackup | Out-Null
      throw "交付/包完整性后置校验失败：已回滚本次运行时备份，未写宿主配置"
    }
    Write-Ok "交付校验（复制后）通过"
  } else {
    Write-Warn "缺少 tools\delivery-governance-check.mjs，跳过复制后交付校验"
  }
  $InstallState = Join-Path $HomeDir ".agent-memory\install-state.json"
  $WalTool = Join-Path $SharedRuntime "tools\wal-governance-check.mjs"
  if (Test-Path -LiteralPath $WalTool) {
    $walText = (& $NodeExe $WalTool --home $HomeDir --json 2>&1 | Out-String)
    $walCode = $LASTEXITCODE
    if ($walCode -ne 0) {
      try {
        New-Item -ItemType Directory -Force -Path (Split-Path $InstallState -Parent) | Out-Null
        $reasonText = ($walText.Trim() -replace "\s+", " ")
        $reasonOut = if ($reasonText.Length -gt 1200) { $reasonText.Substring(0, 1200) } else { $reasonText }
        $stateObj = [pscustomobject]@{
          version      = $RuntimeVersion
          releaseLabel = $ReleaseLabel
          status       = "data-repair-needed"
          reason       = $reasonOut
          at           = (Get-Date).ToString("o")
          runtime      = $SharedRuntime
        }
        Write-Utf8NoBom $InstallState (ConvertTo-JsonText $stateObj)
      } catch {
        Write-Warn ("写 install-state 失败: " + $_.Exception.Message)
      }
      # WAL 失败语义：保留新包 + install-state，不回滚运行时、不写宿主（trap 不触发回滚）。
      $script:InRuntimeInstall = $false
      throw "WAL 数据校验失败：新包文件已保留，未写宿主配置；修复数据后重跑安装器（详见 install-state.json）"
    }
    if (Test-Path -LiteralPath $InstallState) { [IO.File]::Delete($InstallState) }
    Write-Ok "WAL 数据校验通过（install-state 已清理）"
  } else {
    Write-Warn "缺少 tools\wal-governance-check.mjs，跳过 WAL 数据校验"
  }
  if (Test-Path -LiteralPath $DeliveryPost) {
    & $NodeExe $DeliveryPost --installer --home $HomeDir | Out-Host
    if ($LASTEXITCODE -ne 0) {
      # 已到提交点之后：保留现场供排查，不自动回滚（change-gate 会硬失败）。
      $script:InRuntimeInstall = $false
      throw "最终交付校验失败：install-state 仍存在或未清理"
    }
  }
  # 运行时提交点已通过：后续阶段失败不再回滚运行时（宿主清理从下一阶段才开始）。
  $script:InRuntimeInstall = $false
  Write-Ok ("共享运行时 -> " + $SharedRuntime)
}

# ── 1. 生成 memory.cmd（CLI 入口） ──
Write-Step "生成 memory.cmd / start-gui.cmd（CLI / GUI 入口）"
$cmdText = "@echo off`r`nif exist `"%~dp0runtime\node-run.cmd`" (`r`n  `"%~dp0runtime\node-run.cmd`" `"%~dp0engine\cli.mjs`" %*`r`n) else if exist `"%~dp0runtime\win32-x64\node.exe`" (`r`n  `"%~dp0runtime\win32-x64\node.exe`" `"%~dp0engine\cli.mjs`" %*`r`n) else (`r`n  node `"%~dp0engine\cli.mjs`" %*`r`n)`r`n"
$guiText = "@echo off`r`ncd /d `"%~dp0`"`r`nif exist `"%~dp0runtime\node-run.cmd`" (`r`n  `"%~dp0runtime\node-run.cmd`" `"%~dp0engine\cli.mjs`" gui %*`r`n) else if exist `"%~dp0runtime\win32-x64\node.exe`" (`r`n  `"%~dp0runtime\win32-x64\node.exe`" `"%~dp0engine\cli.mjs`" gui %*`r`n) else (`r`n  node `"%~dp0engine\cli.mjs`" gui %*`r`n)`r`n"
if (-not $DryRun) { New-Item -ItemType Directory -Force -Path $SharedRuntime | Out-Null }
$cmdTargets = @((Join-Path $SharedRuntime "memory.cmd"), (Join-Path $SharedRuntime "start-gui.cmd"))
foreach ($cmdPath in $cmdTargets) {
  if ($DryRun) { Write-Dry ("写入口 -> " + $cmdPath) }
  else {
    $text = if ((Split-Path $cmdPath -Leaf) -eq "start-gui.cmd") { $guiText } else { $cmdText }
    try {
      Write-CmdFile $cmdPath $text
      Write-Ok ("入口 -> " + $cmdPath)
    } catch {
      # 安装包目录可能只读；写不进去不影响运行时使用，只警告。
      Write-Warn ("入口写入失败（" + $cmdPath + "）: " + $_.Exception.Message)
    }
  }
}

function Install-OpenCodePlugin {
  $ocDir = ($RuntimeCandidates | Where-Object { $_.host -eq "opencode" }).path
  # 旧版运行时可能就在 plugins 目录下（如 agent-local-memory-1.2.2）；
  # 此时直接复用，避免同时存在两个插件目录导致重复注入。
  if ($SharedRuntime -like (Join-Path $HomeDir ".config\opencode\plugins\*")) { $ocDir = $SharedRuntime }
  if ($DryRun) { Write-Dry ("复制 OpenCode 插件 -> " + $ocDir); return }
  New-Item -ItemType Directory -Force -Path $ocDir | Out-Null
  $pluginSrc = Get-PluginSourceDir
  if ($pluginSrc -ne $ocDir) {
    if ($pluginSrc -eq $Pkg) {
      # 根目录是完整包：只复制插件入口，不能把 engine/models/runtime 整包复制进 plugins。
      Copy-Item (Join-Path $Pkg "local-memory.ts") $ocDir -Force
    } else {
      Copy-Item (Join-Path $pluginSrc "*") $ocDir -Recurse -Force
    }
  }
  Set-BuildString (Join-Path $ocDir "local-memory.ts")
  # 安装后硬校验：P0 注入代码必须在最终加载文件里，防止旧副本覆盖。
  $installedEntry = Join-Path $ocDir "local-memory.ts"
  if (Test-Path -LiteralPath $installedEntry) {
    try {
      $installedText = [IO.File]::ReadAllText($installedEntry, [Text.Encoding]::UTF8)
      if ($installedText.Contains("[agent-memory-p0-rules]") -and $installedText.Contains("P0 铁律注入 system")) {
        Write-Ok ("OpenCode P0 注入代码已安装 -> " + $installedEntry + "（" + [math]::Round((Get-Item $installedEntry).Length / 1KB) + "KB）")
      } else {
        Write-Warn ("OpenCode 插件缺少 P0 注入代码（旧副本）-> " + $installedEntry)
      }
    } catch {
      Write-Warn ("OpenCode 插件 P0 校验失败: " + $_.Exception.Message)
    }
  }
  # 插件 autoGui 需要 <插件目录>\engine\gui-server.mjs；engine/gui 也要接过来。
  foreach ($sub in @("engine", "gui", "models", "node_modules")) {
    $src = Join-Path $SharedRuntime $sub
    if (-not (Test-Path $src)) { continue }
    $link = Join-Path $ocDir $sub
    if (Test-Path $link) { continue }
    try {
      New-Item -ItemType Junction -Path $link -Target $src | Out-Null
    } catch {
      Copy-Item -LiteralPath $src $link -Recurse -Force
    }
  }
  Write-Ok ("OpenCode 插件 -> " + $ocDir + "（复用运行时 " + $SharedRuntime + "）")
}

function Disable-OldPlugins {
  $pluginsDir = Join-Path $HomeDir ".config\opencode\plugins"
  if (-not (Test-Path $pluginsDir)) { return }
  $disabled = Join-Path $HomeDir ".config\opencode\plugins-disabled"
  $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
  $oldNames = @("agent-memory.js", "agent-memory.ts", "local-memory.js", "local-memory.ts")
  Get-ChildItem $pluginsDir -Force -ErrorAction SilentlyContinue | Where-Object {
    $_.FullName -ne $SharedRuntime -and (
      $_.Name -in $oldNames -or ($_.Name -match '^((_archived-)?agent-local-memory-(1\.[0-9]+(\.[0-9]+)?)|agent-memory($|\.)|local-memory($|\.))')
    )
  } | ForEach-Object {
    $old = $_
    if ($DryRun) { Write-Dry ("停用旧插件 -> " + $old.FullName); return }
    New-Item -ItemType Directory -Force -Path $disabled | Out-Null
    try {
      Move-Item -LiteralPath $old.FullName (Join-Path $disabled ($old.Name + "." + $stamp)) -Force
      Write-Ok ("旧插件已停用 -> " + (Join-Path $disabled ($old.Name + "." + $stamp)))
    } catch {
      # 运行中的宿主会占用旧目录（尤其 onnxruntime.dll）：先禁用入口，重启后再归档。
      $entry = Join-Path $old.FullName "local-memory.ts"
      if (Test-Path $entry) {
        try {
          Rename-Item $entry ($entry + ".disabled-" + $stamp) -Force
          Write-Ok ("旧插件入口已禁用（目录被占用，重启后可再归档）-> " + $old.FullName)
        } catch {
          Write-Warn ("旧插件目录无法停用: " + $_.Exception.Message)
        }
      } else {
        Write-Ok ("旧插件入口不存在，目录保留待重启归档 -> " + $old.FullName)
      }
    }
  }

  if (-not $WithMcp) {
    $wbDir = Join-Path $HomeDir ".workbuddy\plugins"
    $wbDisabled = Join-Path $HomeDir ".workbuddy\plugins-disabled"
    foreach ($name in @("agent-memory", "agent-local-memory")) {
      $p = Join-Path $wbDir $name
      if (-not (Test-Path $p)) { continue }
      if ($DryRun) { Write-Dry ("停用 WorkBuddy 旧插件 -> " + $p); continue }
      New-Item -ItemType Directory -Force -Path $wbDisabled | Out-Null
      try {
        Move-Item -LiteralPath $p (Join-Path $wbDisabled ($name + "." + $stamp)) -Force
        Write-Ok ("WorkBuddy 旧插件已停用 -> " + $p)
      } catch {
        Write-Warn ("WorkBuddy 旧插件无法停用（可能被占用，重启后再试）: " + $_.Exception.Message)
      }
    }
  }
}

function Disable-OldSkills {
  $targets = @(
    (Join-Path $HomeDir ".workbuddy\skills\agent-memory"),
    (Join-Path $HomeDir ".codex\skills\agent-memory"),
    (Join-Path $HomeDir ".pi\agent\skills\agent-memory"),
    (Join-Path $HomeDir ".hermes\skills\productivity\agent-memory")
  )
  foreach ($dir in $targets) {
    if (-not (Test-Path -LiteralPath $dir)) { continue }
    if ($DryRun) { Write-Dry ("停用旧 skill -> " + $dir); continue }
    $parent = Split-Path $dir -Parent
    $disabled = Join-Path $parent "_disabled"
    New-Item -ItemType Directory -Force -Path $disabled | Out-Null
    $dest = Join-Path $disabled ((Split-Path $dir -Leaf) + "." + (Get-Date -Format "yyyyMMdd-HHmmss"))
    try {
      Move-Item -LiteralPath $dir $dest -Force
      Write-Ok ("旧 skill 已停用 -> " + $dest)
    } catch {
      # 旧 skill 被占用不应中断整个安装。
      Write-Warn ("旧 skill 无法停用（可能被占用，重启后再试）: " + $_.Exception.Message)
    }
  }
}

function Remove-CodexLegacyMcp {
  # 1.5.14-fixed r2（D3）：选“保留旧版”时不得移除旧 Codex MCP 段（调用方与函数内双重守卫）。
  if (-not $script:DisableOld) { Write-Skip "按选择保留 Codex 旧 MCP 段（未移除）"; return }
  $cfg = Join-Path $HomeDir ".codex\config.toml"
  if (-not (Test-Path -LiteralPath $cfg)) { return }
  $lines = Get-Content -LiteralPath $cfg
  $out = @()
  $skipping = $false
  $changed = $false
  foreach ($line in $lines) {
    # 旧 MCP 段（含各子表）整段移除，避免留下孤儿子表。
    if ($line -match '^\s*\[mcp_servers\.(agent_memory|agent-local-memory|agent_local_memory)(\.[^\]]*)?\]\s*$') {
      # 1.5.14-fixed r2（GLM r2 复核 P3）：同时移除紧邻在前的安装器注释行，避免用户误以为旧 MCP 配置仍在。
      if ($out.Count -gt 0 -and $out[$out.Count - 1] -match '^\s*#.*agent-local-memory.*(安装器写入|可整段删除)') {
        # Count=1 时 $out[0..-1] 会取回两个元素，单独处理。
        if ($out.Count -gt 1) { $out = @($out[0..($out.Count - 2)]) } else { $out = @() }
      }
      $skipping = $true
      $changed = $true
      continue
    }
    if ($skipping) {
      if ($line -match '^\s*\[') { $skipping = $false }
      else { continue }
    }
    $out += $line
  }
  if (-not $changed) { return }
  if ($DryRun) { Write-Dry ("移除 Codex 旧 MCP 段 -> " + $cfg); return }
  Copy-Item -LiteralPath $cfg ($cfg + ".bak-agent-local-memory") -Force
  Write-Utf8NoBom $cfg ($out -join "`r`n")
  Write-Ok "Codex 旧 MCP 段已移除"
}

# ── 1.5 共享运行时 + OpenCode 原生插件 ──
Write-Step "安装共享运行时"
$ocDir = ($RuntimeCandidates | Where-Object { $_.host -eq "opencode" }).path
if ($SharedRuntime -like (Join-Path $HomeDir ".config\opencode\plugins\*")) { $ocDir = $SharedRuntime }
$withPlugin = ($Target -eq "all" -or $Target -eq "opencode") -and ($SharedRuntime -eq $ocDir)
Install-SharedRuntime -WithPlugin:$withPlugin
# 1.5.14-fixed r2（D2/D3）：运行时安装 + 校验全部通过后才清理/改动宿主环境（提交点之后）；
# 复制/校验阶段失败由 Install-SharedRuntime / trap 回滚运行时，宿主保持原样。
Write-Step "清理旧插件 / 重复引用"
# 保留 SharedRuntime 与目标 OpenCode 插件入口两处合法路径；其余重复入口（含旧版目录）停用。
Disable-DuplicatePlugins $SharedRuntime $ocDir
if ($script:DisableOld) {
  Disable-OldPlugins
  Disable-OldSkills
  if ($Target -eq "all" -or $Target -eq "codex") { Remove-CodexLegacyMcp }
} else {
  Write-Skip "按选择保留旧插件 / 旧 skill / Codex 旧 MCP（未停用、未移除）"
}
if (($Target -eq "all" -or $Target -eq "opencode") -and ($SharedRuntime -ne $ocDir)) {
  Install-OpenCodePlugin
}
Save-RuntimePointer
Write-MemoryBin
if ($DryRun) {
  Write-Dry "自动调参（按 CPU/内存，--if-empty）"
} else {
  try {
    $tuneOut = & $NodeExe (Join-Path $SharedRuntime "engine\cli.mjs") tune --apply --if-empty --profile cache --project $HomeDir 2>&1
    if ($LASTEXITCODE -ne 0) {
      Write-Warn ("自动调参失败（exit=" + $LASTEXITCODE + "）: " + (($tuneOut | Out-String).Trim()))
    } else {
      Write-Ok "自动调参（按 CPU/内存，仅首次）"
    }
    if (-not $NoConfigFix) {
      try { Repair-StaleAgentParams } catch { Write-Warn ("旧覆盖修正失败: " + $_.Exception.Message) }
    }
  } catch {
    Write-Warn ("自动调参失败: " + $_.Exception.Message)
  }
}

# ── 2. 安装 skill 到各宿主 ──
Write-Step "安装 skill"
# 五个 skill 都是运行时能力的一部分：journal（记忆沉淀）、local-memory（工具用法）、project-governance（治理流程）、project-file-governance（文件/临时资产）、grill-me（决策质询+七要素）。
# 升级时也必须更新，否则代码支持新流程、宿主 skill 还是旧说明。
$skillSets = @("agent-local-memory-journal", "local-memory", "project-governance", "project-file-governance", "grill-me")
$skillBases = @()
if ($Target -eq "all" -or $Target -eq "opencode") { $skillBases += (Join-Path $HomeDir ".config\opencode\skills") }
if ($Target -eq "all" -or $Target -eq "workbuddy") { $skillBases += (Join-Path $HomeDir ".workbuddy\skills") }
if ($Target -eq "all" -or $Target -eq "codex") { $skillBases += (Join-Path $HomeDir ".codex\skills") }
if ($Target -eq "all" -or $Target -eq "hermes") { $skillBases += (Join-Path $HomeDir ".hermes\skills\productivity") }
if ($Target -eq "all" -or $Target -eq "pi") { $skillBases += (Join-Path $HomeDir ".pi\agent\skills") }
foreach ($base in $skillBases) {
  foreach ($name in $skillSets) {
    $src = Join-Path $Pkg ("skills\" + $name + "\SKILL.md")
    if (-not (Test-Path -LiteralPath $src)) { continue }
    $dir = Join-Path $base $name
    if ($DryRun) { Write-Dry ("复制 skill -> " + $dir); continue }
    try {
      Write-SkillFile $src $dir
      Write-Ok ("skill -> " + $dir)
    } catch {
      # 单个宿主的 skill 目录被占用，不阻断其他宿主安装。
      Write-Warn ("skill 写入失败（" + $dir + "）: " + $_.Exception.Message)
    }
  }
}

# ── 2.2 收录 builtin 到插件库（安装即有；不依赖宿主重启）──
try {
  $dataDir = Join-Path $HomeDir ".agent-memory"
  if ($DryRun) {
    Write-Dry ("收录 builtin skill -> " + (Join-Path $dataDir "skills"))
  } else {
    $regOut = & $NodeExe (Join-Path $SharedRuntime "engine\cli.mjs") skill register-builtins --data-dir $dataDir 2>&1
    $regLine = (($regOut | Select-Object -Last 1) -join "").Trim()
    if ($LASTEXITCODE -eq 0) { Write-Ok ("builtin 收录: " + $regLine) }
    else { Write-Warn ("builtin 收录失败: " + $regLine) }
    # 1.5.7：收录后统一同步到所有已注册宿主，写 alm-managed 标记；旧版无标记副本先备份再接管。
    # 必须传 --home $HomeDir：测试/多实例用临时 HomeRoot 时不得写真实宿主。
    $syncOut = & $NodeExe (Join-Path $SharedRuntime "engine\cli.mjs") skill sync --force --data-dir $dataDir --home $HomeDir 2>&1
    $syncLine = (($syncOut | Select-Object -Last 3) -join " / ").Trim()
    if ($LASTEXITCODE -eq 0) { Write-Ok ("skill 全宿主同步: " + $syncLine) }
    else { Write-Warn ("skill 全宿主同步失败: " + $syncLine) }
  }
} catch {
  Write-Warn ("builtin 收录异常: " + $_.Exception.Message)
}

# ── 2.5 稳定 hook 启动器：宿主只认 ~/.agent-memory/bin，不认包目录 ──
function Install-HookLauncher {
  $bin = Join-Path $HomeDir ".agent-memory\bin"
  $launcher = Join-Path $bin "hook-launcher.mjs"
  if ($DryRun) {
    Write-Dry ("安装 hook 启动器 -> " + $launcher + "（DryRun：不写 runtime.json/不复制）")
    return $launcher
  }
  New-Item -ItemType Directory -Force -Path $bin | Out-Null
  $src = Join-Path $Pkg "engine\hook-launcher.mjs"
  if (Test-Path -LiteralPath $src) {
    Copy-Item -LiteralPath $src -Destination $launcher -Force
  }
  $pointer = Join-Path $HomeDir ".agent-memory\runtime.json"
  $payload = [pscustomobject]@{ version = $RuntimeVersion; releaseLabel = $ReleaseLabel; path = $SharedRuntime; updatedAt = (Get-Date).ToString("o") }
  Write-Utf8NoBom $pointer (ConvertTo-JsonText $payload)
  return $launcher
}

# ── 2.5 通用 UserPromptSubmit hook（Codex / WorkBuddy 直接加载） ──
function Install-PromptHook([string]$settingsPath, [string]$hostName) {
  $launcher = Install-HookLauncher
  # 1.5.11-fixed：hook 统一经 runtime\node-run.cmd（系统 Node 写绝对路径 / 包内指向 node.exe），
  # 避免运行期 PATH 漂移与 "Program Files" 空格直接进入 Codex 命令。
  $nodeRun = Join-Path $SharedRuntime "runtime\node-run.cmd"
  $nodeForHook = if (Test-Path -LiteralPath $nodeRun) {
    $nodeRun
  } elseif ($NodeExe -ne "node") {
    $NodeExe
  } else {
    "node"
  }
  # 1.4.8 整改（宿主实测）：命令解析方式不同，按宿主分别构造。
  # - Codex 0.165：按空白拆分直接执行，不能加引号（加引号整串被当程序名）；
  # - WorkBuddy：经 PortableGit bash 执行，必须加引号且用正斜杠，否则反斜杠被吃掉（exit 127）。
  $hostLower = $hostName.ToLower()
  if ($hostLower -eq "workbuddy") {
    $nodeQ = '"' + ($nodeForHook -replace '\\', '/') + '"'
    $launcherQ = '"' + ($launcher -replace '\\', '/') + '"'
    $command = $nodeQ + ' ' + $launcherQ + ' --host ' + $hostLower + ' --auto-embed'
  } else {
    if (($nodeForHook -match '\s') -or ($launcher -match '\s')) {
      Write-Warn ("$hostName hook 路径含空格，Codex 可能无法执行：" + $nodeForHook + " " + $launcher)
    }
    $command = $nodeForHook + ' ' + $launcher + ' --host ' + $hostLower + ' --auto-embed'
  }
  $exists = Test-Path -LiteralPath $settingsPath
  $j = $null
  if ($exists) {
    try {
      $j = Get-Content -LiteralPath $settingsPath -Raw | ConvertFrom-Json
    } catch {
      $script:HardSkip++
      $script:HardSkipHosts += $hostName
      Write-Warn ("$hostName 配置解析失败，跳过该宿主 hook（原文件未改动）: " + $_.Exception.Message)
      return
    }
    if ($null -eq $j -or $j -is [System.Array] -or -not ($j -is [pscustomobject])) {
      $script:HardSkip++
      $script:HardSkipHosts += $hostName
      Write-Warn ("$hostName 配置结构异常（顶层不是对象），跳过该宿主 hook（原文件未改动）")
      return
    }
    if (-not $j.PSObject.Properties["hooks"]) {
      $j | Add-Member -NotePropertyName hooks -NotePropertyValue ([pscustomobject]@{}) -Force
    } elseif (-not ($j.hooks -is [pscustomobject])) {
      $script:HardSkip++
      $script:HardSkipHosts += $hostName
      Write-Warn ("$hostName 配置 hooks 结构异常，跳过该宿主 hook（原文件未改动）")
      return
    }
  } else {
    $j = [pscustomobject]@{ hooks = [pscustomobject]@{} }
  }
  if ($DryRun) {
    Write-Dry ("安装 $hostName UserPromptSubmit hook -> " + $settingsPath)
    return
  }
  New-Item -ItemType Directory -Force -Path (Split-Path $settingsPath) | Out-Null
  if ($exists) {
    Copy-Item -LiteralPath $settingsPath ($settingsPath + ".bak-agent-local-memory-" + (Get-Date -Format "yyyyMMddHHmmss")) -Force
  }
  $rawExisting = @($j.hooks.UserPromptSubmit)
  $existing = @($rawExisting | Where-Object { $_ -ne $null })
  $needsClean = $rawExisting.Count -ne $existing.Count
  $keptHook = $false
  $changed = $false
  $groups = @()
  foreach ($g in $existing) {
    # 非对象组（旧格式/第三方字符串）原样保留，不因结构不识别而丢弃用户配置。
    if (-not ($g -is [pscustomobject])) { $groups += $g; continue }
    $hooks = @()
    foreach ($h in @($g.hooks)) {
      if ($h -and ($h.command -like "*hook-bridge.mjs*" -or $h.command -like "*hook-launcher.mjs*")) {
        if ($keptHook) { $changed = $true; continue }  # 重复 hook：丢弃
        $keptHook = $true
        if ($h.command -ne $command) { $h.command = $command; $changed = $true }
        if ($h.timeout -ne 60) { $h.timeout = 60; $changed = $true }
        $hooks += $h
      } else {
        $hooks += $h
      }
    }
    if ($hooks.Count -gt 0) {
      $g.hooks = @($hooks)
      $groups += $g
    } else {
      $changed = $true
    }
  }
  if (-not $keptHook) {
    $groups += [pscustomobject]@{
      matcher = "*"
      hooks   = @([pscustomobject]@{ type = "command"; command = $command; timeout = 60 })
    }
    $changed = $true
  }
  if ($changed -or $needsClean) {
    $j.hooks | Add-Member -NotePropertyName UserPromptSubmit -NotePropertyValue @($groups) -Force
    Write-Utf8NoBom $settingsPath (ConvertTo-JsonText $j)
    if ($keptHook) { Write-Ok ("$hostName hook 已更新（去重；--host " + $hostName.ToLower() + "）-> " + $settingsPath) }
    else { Write-Ok ("$hostName hook -> " + $settingsPath) }
  } else {
    Write-Ok ("$hostName hook 已存在，跳过")
  }
}

# ── 3. Codex：hook 优先，MCP 可选 ──
if (-not $UpgradeOnly -and ($Target -eq "all" -or $Target -eq "codex")) {
  Write-Step "安装 Codex hook / AGENTS.md"
  Install-PromptHook (Join-Path $HomeDir ".codex\hooks.json") "Codex"

  $agents = Join-Path $HomeDir ".codex\AGENTS.md"
  $rule = @"
# 全局记忆规则（agent-local-memory）

- 记忆由 Codex 的 `UserPromptSubmit` hook 自动召回并注入；不要每轮主动调用 memory_search。
- 做出决策、发现可复用结论、或用户给出长期偏好后，用 memory_add 写入；项目默认 project，跨项目稳定事实才 global。
- 不写 API key、密码、令牌、私钥；工具会脱敏，但不要依赖。
"@
  if ($DryRun) {
    Write-Dry ("写 Codex 全局 AGENTS.md -> " + $agents)
  } elseif (-not (Test-Path -LiteralPath $agents)) {
    Write-Utf8NoBom $agents $rule
    Write-Ok ("Codex AGENTS.md -> " + $agents)
  } else {
    $cur = Get-Content -LiteralPath $agents -Raw
    if ($cur -notmatch "UserPromptSubmit.*hook") {
      Copy-Item -LiteralPath $agents ($agents + ".bak-agent-local-memory") -Force
      Write-Utf8NoBom $agents ($cur + "`r`n" + $rule)
      Write-Ok "Codex AGENTS.md 已追加记忆规则"
    }
  }

  if ($WithMcp) {
    $cfg = Join-Path $HomeDir ".codex\config.toml"
    $mcpPath = ToUnix (Join-Path $SharedRuntime "engine\mcp-server.mjs")
    if ($DryRun) {
      Write-Dry ("追加 [mcp_servers.agent_local_memory] -> " + $cfg)
    } else {
      New-Item -ItemType Directory -Force -Path (Split-Path $cfg) | Out-Null
      $existing = ""
      if (Test-Path -LiteralPath $cfg) { $existing = Get-Content -LiteralPath $cfg -Raw }
      if ($existing -notmatch "mcp_servers\.agent_local_memory") {
        if (Test-Path -LiteralPath $cfg) { Copy-Item -LiteralPath $cfg ($cfg + ".bak-agent-local-memory") -Force }
        $block = "`r`n# ── agent-local-memory（安装器写入，可整段删除）──`r`n[mcp_servers.agent_local_memory]`r`ncommand = `"node`"`r`nargs = [`"$mcpPath`"]`r`ndefault_tools_approval_mode = `"approve`"`r`n"
        Write-Utf8NoBom $cfg ($existing + $block)
        Write-Ok "Codex MCP 已写入（-WithMcp）"
      } else {
        Write-Ok "Codex MCP 已存在，跳过"
      }
    }
  }
}

# ── 4. WorkBuddy：hook 优先，MCP 插件清单可选 ──
if (-not $UpgradeOnly -and ($Target -eq "all" -or $Target -eq "workbuddy")) {
  Write-Step "安装 WorkBuddy hook"
  Install-PromptHook (Join-Path $HomeDir ".workbuddy\settings.json") "WorkBuddy"

  if ($WithMcp) {
    $pluginDir = Join-Path $HomeDir ".workbuddy\plugins\agent-local-memory"
    $manifestDir = Join-Path $pluginDir ".codebuddy-plugin"
    $mcpPath = ToUnix (Join-Path $SharedRuntime "engine\mcp-server.mjs")
    $manifest = [ordered]@{
      name        = "agent-local-memory"
      version     = $RuntimeVersion
      description = "跨 agent 持久记忆：项目/全局分域、事实层、关键词+向量召回"
      skills      = "./skills"
      mcpServers  = [ordered]@{
        "agent-local-memory" = [ordered]@{
          type    = "stdio"
          command = "node"
          args    = @($mcpPath)
        }
      }
    } | ConvertTo-Json -Depth 6
    if ($DryRun) {
      Write-Dry ("生成 WorkBuddy 插件清单 -> " + $manifestDir)
    } else {
      New-Item -ItemType Directory -Force -Path $manifestDir | Out-Null
      Write-Utf8NoBom (Join-Path $manifestDir "plugin.json") $manifest
      $pluginSkill = Join-Path $pluginDir "skills\agent-local-memory-journal"
      Write-SkillFile (Join-Path $Pkg "skills\agent-local-memory-journal\SKILL.md") $pluginSkill
      Write-Ok ("WorkBuddy 插件清单 -> " + $manifestDir)
    }
  }
}
# ── 4.5 Pi：共享运行时 + extension + MCP ──
$hasPi = Test-Path (Join-Path $HomeDir ".pi\agent")
if ($Target -eq "pi" -or ($Target -eq "all" -and $hasPi)) {
  Write-Step "安装 Pi（自包含运行时 + extension + MCP）"
  if ($DryRun) {
    Write-Dry "调用 adapters\pi\install.ps1 -DryRun"
    & (Join-Path $Pkg "adapters\pi\install.ps1") -Runtime $SharedRuntime -HomeRoot $HomeDir -DryRun
  } else {
    & (Join-Path $Pkg "adapters\pi\install.ps1") -Runtime $SharedRuntime -HomeRoot $HomeDir
    if ($LASTEXITCODE -ne 0) { throw "Pi 安装失败（exit=$LASTEXITCODE）" }
    Write-Ok "Pi runtime/extension/MCP -> ~/.pi/agent/agent-memory"
  }
}

# ── 4.6 Loomy：V1 插件 + MCP + skill（配置在 C:\Users\Public\Loomy\<hash>） ──
if ($Target -eq "all" -or $Target -eq "loomy") {
  Write-Step "安装 Loomy（V1 插件 + MCP + skill）"
  $loomyArgs = @{
    Runtime   = $SharedRuntime
    SkillFile = (Join-Path $Pkg "skills\agent-local-memory-journal\SKILL.md")
    HomeRoot  = $HomeDir
  }
  if ($LoomyRoot) { $loomyArgs.LoomyRoot = $LoomyRoot }
  if ($DryRun) { $loomyArgs.DryRun = $true }
  try {
    & (Join-Path $Pkg "adapters\loomy\install.ps1") @loomyArgs
    if ($LASTEXITCODE -ne 0) { throw "exit=$LASTEXITCODE" }
    if (-not $DryRun) { Write-Ok "Loomy 插件/MCP/skill 已接入（未检测到 Loomy 时自动跳过）" }
  } catch {
    Write-Warn ("Loomy 接入失败（已跳过，不阻断其他宿主）: " + $_.Exception.Message)
  }
}

# ── 5. 生成 HTTP MCP 启动脚本（多 agent 共用一个常驻进程） ──
Write-Step "生成 HTTP MCP 启动脚本"
$httpText = "@echo off`r`nif exist `"%~dp0runtime\node-run.cmd`" (`r`n  `"%~dp0runtime\node-run.cmd`" `"%~dp0engine\mcp-http.mjs`" --port 8765`r`n) else if exist `"%~dp0runtime\win32-x64\node.exe`" (`r`n  `"%~dp0runtime\win32-x64\node.exe`" `"%~dp0engine\mcp-http.mjs`" --port 8765`r`n) else (`r`n  node `"%~dp0engine\mcp-http.mjs`" --port 8765`r`n)`r`n"
$httpTargets = @((Join-Path $SharedRuntime "start-mcp-http.cmd"))
foreach ($httpCmd in $httpTargets) {
  if ($DryRun) { Write-Dry ("写 start-mcp-http.cmd -> " + $httpCmd) }
  else {
    try {
      Write-CmdFile $httpCmd $httpText
      Write-Ok ("start-mcp-http.cmd -> " + $httpCmd)
    } catch {
      Write-Warn ("start-mcp-http.cmd 写入失败: " + $_.Exception.Message)
    }
  }
}

Write-Host ""
Write-Host "=== 安装完成（hook 优先，MCP 可选） ==="
Write-Host "1) Codex / WorkBuddy 的 UserPromptSubmit hook 已安装：每轮自动召回并写入，不依赖模型主动调工具。"
Write-Host "   首次运行如提示“信任 hook”，请确认；headless 可用 --dangerously-bypass-hook-trust。"
Write-Host "2) 需要模型显式 search/add 时，重跑安装并加 -WithMcp。"
Write-Host "3) Hermes 在 Linux/容器：在 Hermes 内部运行"
Write-Host "   sh adapters/hermes/install.sh --hermes-home {hermes-home}"
Write-Host "   然后 memory import --source hindsight --list-banks 确认 bank"
Write-Host ""
Write-Host "=== 验证 ==="
Write-Host ("   " + (Join-Path $SharedRuntime "memory.cmd") + " stats")
Write-Host ("   node " + (Join-Path $SharedRuntime "engine\cli.mjs") + " stats")
Write-Host ("   node " + (Join-Path $Pkg "tests\mcp-smoke.mjs"))
Write-Host ("   node " + (Join-Path $Pkg "tests\http-smoke.mjs"))

# ── 5.5 更新 GUI 进程：旧 GUI 是 detached 进程，重启宿主不会杀掉它 ──
if ($DryRun) {
  Write-Dry ("升级后如 GUI 版本不一致，将停止旧进程并拉起 v" + $RuntimeVersion + "（-NoGuiRestart 可关闭）")
} elseif (-not $NoGuiRestart -and $HomeDir -eq $HOME) {
  Write-Step "更新 GUI 进程（确保新版本立即生效）"
  $stopped = Stop-OldGui $GuiPort
  $health = Get-GuiHealth $GuiPort
  # 复制阶段可能已经为释放 DLL 停过 GUI；此时没有健康实例，也要拉起新版。
  if ($stopped -or -not $health) {
    $guiOk = Start-NewGui $GuiPort
    if ($guiOk) { Write-Ok "GUI 已就绪" } else { Write-Warn "GUI 未就绪；安装完成后执行 memory gui 启动" }
  } else {
    Write-Ok ("GUI 已是当前版本（v" + $RuntimeVersion + "）")
  }
} else {
  Write-Skip "跳过 GUI 进程更新（-NoGuiRestart 或自定义 HomeRoot）"
}

# ── 6. 自检与日志归档（方便回传排查） ──
Write-Step "自检"
if (-not $DryRun) {
  try {
    $prevEnc = [Console]::OutputEncoding
    try {
      [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
      $stats = (& $NodeExe (Join-Path $SharedRuntime "engine\cli.mjs") stats --project $HomeDir 2>&1 | Out-String)
    } finally {
      [Console]::OutputEncoding = $prevEnc
    }
    Write-Log "INFO" "verify.stats" (($stats -replace "`r?`n", " / ").Trim()) ""
  } catch {
    Write-Warn ("stats 自检失败: " + $_.Exception.Message)
  }
  # ── 1.5.3：旧 P6–P9 迁移（-Yes 才 apply；失败不阻断安装） ──
  try {
    $migPath = Join-Path $SharedRuntime "tools\migrate-1.5.3.mjs"
    if (Test-Path -LiteralPath $migPath) {
      $migArgs = @($migPath, "--data-dir", $HomeDir)
      if ($Yes) { $migArgs += "--apply" }
      $migRaw = (& $NodeExe @migArgs 2>&1 | Out-String)
      Write-Log "INFO" "migrate.1.5.3" (($migRaw -replace "`r?`n", " ").Trim()) ""
      if ($Yes) { Write-Ok "旧 P6–P9 已迁移到 P6（legacy/archived）" }
      else { Write-Skip "旧 P6–P9 迁移 dry-run（-Yes 时 apply）" }
    }
  } catch {
    Write-Warn ("旧 P6–P9 迁移失败: " + $_.Exception.Message)
  }
  # ── 1.4.8 整改（D1）：代理补丁相关步骤已彻底移除（不再扫描/应用/锁 MCP/改 baseURL） ──
  # ── 1.4.7：安装时 P0 注入测试 + 孤儿梳理 + 非旧版迁移提示 ──
  $cliPath = Join-Path $SharedRuntime "engine\cli.mjs"
  try {
    $baseRaw = (& $NodeExe $cliPath p0-baseline apply --json --project $HomeDir 2>&1 | Out-String)
    $base = $null
    try { $base = $baseRaw | ConvertFrom-Json } catch {}
    if ($base -and $base.ok) {
      $changed = @($base.added).Count + @($base.replaced).Count
      if ($changed -gt 0) { Write-Ok ("预制基线 v" + $base.version + " 已写入/替换 " + $changed + " 条（用户修改优先）") }
    }
    $p0Raw = (& $NodeExe $cliPath p0-check --json --project $HomeDir 2>&1 | Out-String)
    $p0 = $null
    try { $p0 = $p0Raw | ConvertFrom-Json } catch {}
    if ($p0 -and $p0.ok) {
      Write-Ok ("P0 注入测试通过（" + $p0.count + " 条，索引 " + $p0.indexed + "）")
    } else {
      Write-Warn "P0 注入测试未通过，重试预制基线并修复索引"
      & $NodeExe $cliPath p0-baseline apply --json --project $HomeDir 2>&1 | Out-Null
      & $NodeExe $cliPath repair-rules --json --project $HomeDir 2>&1 | Out-Null
      $p0Raw = (& $NodeExe $cliPath p0-check --json --project $HomeDir 2>&1 | Out-String)
      try { $p0 = $p0Raw | ConvertFrom-Json } catch {}
      if ($p0 -and $p0.ok) { Write-Ok ("P0 索引已修复（" + $p0.count + " 条）") }
      else {
        Write-Warn "P0 仍为空：请检查 memory rules 或导入旧铁律"
        # 1.4.7 四轮（评审 P1-4）：升级场景（本机已有旧运行时）且 -Yes 无人值守时，
        # 「P0 为空 + 可见条目为 0」= 用户记忆库实际不可见，必须硬失败而不是 warn 过关。
        if ($Yes -and $HadRuntime) {
          $vis = -1
          try {
            $stRaw = (& $NodeExe $cliPath stats --json --project $HomeDir 2>&1 | Out-String)
            $stObj = $stRaw | ConvertFrom-Json
            if ($stObj -and $null -ne $stObj.visible) { $vis = [int]$stObj.visible }
          } catch {}
          if ($vis -eq 0) {
            Write-Host "[fail] 升级后可见条目为 0：记忆库不可见（疑似旧库迁移失败），已中止安装。" -ForegroundColor Red
            Write-Host "       回滚：把 .agent-memory 换回升级前备份，或运行 memory doctor --fix 后复查 memory stats。" -ForegroundColor Red
            Write-Log "ERROR" "install.p0" "upgrade visible=0, abort" ""
            exit 1
          }
        }
      }
    }
  } catch {
    Write-Warn ("P0 注入测试失败: " + $_.Exception.Message)
  }
  try {
    $orphanRaw = (& $NodeExe $cliPath orphans --apply --json --project $HomeDir 2>&1 | Out-String)
    $orphan = $null
    try { $orphan = $orphanRaw | ConvertFrom-Json } catch {}
    if ($orphan -and $orphan.total -gt 0) {
      Write-Ok ("孤儿记忆 " + $orphan.total + " 条已归入 P5（可恢复；memory orphans --json 查看）")
    } else {
      Write-Ok "孤儿记忆检查通过（0 条）"
    }
  } catch {
    Write-Warn ("孤儿记忆梳理失败: " + $_.Exception.Message)
  }
  try {
    $migArgs = @($cliPath, "migration-status", "--json", "--project", $HomeDir)
    if (-not $HadRuntime) { $migArgs += "--new-install" }
    $migRaw = (& $NodeExe @migArgs 2>&1 | Out-String)
    $mig = $null
    try { $mig = $migRaw | ConvertFrom-Json } catch {}
    if ($mig -and $mig.needsPrompt) {
      Write-Warn ("检测到其他记忆源：其他项目 " + $mig.otherProjectCount + " 个，外部记录 " + $mig.foreignRecords + " 条，外部源 " + $mig.externalSources.Count + " 个")
      Write-Host "[提示] 这不是旧版本升级。请先从旧插件/其他记忆导出，再运行："
      Write-Host ("       " + (Join-Path $SharedRuntime "memory.cmd") + " import --source all --yes")
      Write-Host ("       " + (Join-Path $SharedRuntime "memory.cmd") + " ladder --apply")
      Write-Host "       P4 明细 → P3 要点 → P2 专题 → P1 规律 → P0 铁律；其余归 P5。"
    } else {
      Write-Ok "迁移检查通过（没有其他项目/外部记忆源）"
    }
  } catch {
    Write-Warn ("迁移检查失败: " + $_.Exception.Message)
  }
  try {
    $ladderArgs = '"' + (Join-Path $SharedRuntime "engine\cli.mjs") + '" ladder --apply --json'
    Start-Process -FilePath $NodeExe -ArgumentList $ladderArgs -WindowStyle Hidden -ErrorAction Stop | Out-Null
    Write-Ok "P0 自动蒸馏已排队（后台，不阻塞安装）"
  } catch {
    Write-Warn ("P0 自动蒸馏未能启动（可稍后运行 memory ladder --apply）: " + $_.Exception.Message)
  }
  foreach ($pair in @(
      [pscustomobject]@{ host = "codex"; name = "Codex"; path = (Join-Path $HomeDir ".codex\hooks.json") },
      [pscustomobject]@{ host = "workbuddy"; name = "WorkBuddy"; path = (Join-Path $HomeDir ".workbuddy\settings.json") }
    )) {
    if ($Target -ne "all" -and $Target -ne $pair.host) { continue }
    if (-not (Test-Path $pair.path)) {
      if ($UpgradeOnly) { Write-Skip ($pair.name + " 配置不存在（UpgradeOnly 不安装）") }
      else { Write-Warn ($pair.name + " 配置不存在: " + $pair.path) }
      continue
    }
    $hit = (Get-Content $pair.path -Raw) -match "hook-launcher\.mjs|hook-bridge\.mjs"
    Write-Log "INFO" "verify.hook" ($pair.name + " hook-bridge=" + $hit) ($pair.path)
    if ($hit) { Write-Ok ($pair.name + " hook 校验通过") } else { Write-Warn ($pair.name + " hook 未在配置中找到") }
  }
} else {
  Write-Dry "DryRun：跳过配置回读校验"
}

Write-Step "清理旧插件与旧文件"
if (-not $DryRun) {
  # 1) 运行时目录里的旧插件副本（plugins/）：只保留当前插件入口，避免新旧同时注入。
  $stalePlugins = Join-Path $SharedRuntime "plugins"
  if ((Test-Path -LiteralPath $stalePlugins) -and ($SharedRuntime -ne $ocDir)) {
    try {
      [IO.Directory]::Delete($stalePlugins, $true)
      Write-Ok "已清理运行时旧插件副本 plugins/"
    } catch {
      Write-Warn ("旧插件副本清理失败: " + $_.Exception.Message)
    }
  }
  # 2) 运行时根目录的旧配置备份（runtime.json.bak-*），不碰用户记忆数据。
  $oldBaks = @(Get-ChildItem -LiteralPath $SharedRuntime -Filter "runtime.json.bak-*" -File -Force -ErrorAction SilentlyContinue)
  foreach ($f in $oldBaks) {
    try { [IO.File]::Delete($f.FullName) } catch {}
  }
  if ($oldBaks.Count) { Write-Ok ("已清理旧配置备份 " + $oldBaks.Count + " 个") }
  # 3) 1.5.11-fixed：系统 Node 模式移除旧 runtime\node.exe；先扫描已知宿主配置的外部引用。
  if ($UsingSystemNode -and ($Pkg -ne $SharedRuntime)) {
    $oldNode = Join-Path $SharedRuntime "runtime\win32-x64\node.exe"
    if (Test-Path -LiteralPath $oldNode) {
      $refs = @()
      $configFiles = @(
        (Join-Path $HomeDir ".codex\hooks.json"),
        (Join-Path $HomeDir ".codex\config.toml"),
        (Join-Path $HomeDir ".workbuddy\settings.json"),
        (Join-Path $HomeDir ".config\opencode\opencode.json"),
        (Join-Path $HomeDir ".pi\agent\mcp.json")
      )
      foreach ($cf in $configFiles) {
        if (-not (Test-Path -LiteralPath $cf)) { continue }
        try {
          $txt = [IO.File]::ReadAllText($cf, [Text.Encoding]::UTF8)
          if ($txt -match 'runtime[\\/]win32-x64[\\/]node\.exe') { $refs += $cf }
        } catch {}
      }
      if ($refs.Count) {
        Write-Warn ("旧 runtime\node.exe 仍被外部配置引用，保留不删: " + ($refs -join ", "))
      } else {
        try {
          [IO.File]::Delete($oldNode)
          $winDir = Split-Path $oldNode -Parent
          if ((Test-Path -LiteralPath $winDir) -and -not (Get-ChildItem -LiteralPath $winDir -Force -ErrorAction SilentlyContinue)) {
            [IO.Directory]::Delete($winDir)
          }
          Write-Ok "已移除重复的 runtime\win32-x64\node.exe（系统 Node 优先）"
        } catch {
          Write-Warn ("删除旧 runtime node.exe 失败: " + $_.Exception.Message)
        }
      }
    }
  }
} else {
  Write-Dry "清理运行时旧插件副本 / 旧配置备份"
}

Write-Step "校验运行时与安装包一致"
if (-not $DryRun -and ($Pkg -ne $SharedRuntime)) {
  $freshFiles = @(
    "local-memory.ts",
    "engine\shard.mjs",
    "engine\length-standard.mjs",
    "engine\habits.mjs",
    "tests\recall-accuracy-synth.mjs",
    "tests\recall-budget.mjs"
  )
  $stale = @()
  foreach ($rel in $freshFiles) {
    $a = Join-Path $Pkg $rel
    $b = Join-Path $SharedRuntime $rel
    if (-not (Test-Path -LiteralPath $a) -or -not (Test-Path -LiteralPath $b)) { continue }
    $ha = Get-NormalizedSha256 $a
    $hb = Get-NormalizedSha256 $b
    if ($ha -ne $hb) { $stale += $rel }
  }
  if ($stale.Count) {
    # 1.5.14-fixed r2（D9）：关键文件哈希不一致属硬失败（exit 1），不再只告警。
    throw ("运行时与安装包关键文件哈希不一致（校验失败）: " + ($stale -join ", ") + "；备份: " + $script:LastBackupPath)
  } else {
    Write-Ok "运行时与安装包一致（关键文件哈希相同）"
  }
} else {
  Write-Dry "校验运行时关键文件与安装包哈希一致"
}

Write-Step "核对运行时全量文件清单"
if (-not $DryRun -and ($Pkg -ne $SharedRuntime)) {
  # 允许运行时独有的数据/状态文件；其余顶层项必须能在安装包里找到。
  $allowExtra = @("logs", "backups", "runtime.json", "gui.pid", "opts.json", "node_modules", "models", "runtime")
  $pkgTop = @(Get-ChildItem -LiteralPath $Pkg -Force -ErrorAction SilentlyContinue | ForEach-Object { $_.Name })
  $extraTop = @()
  foreach ($item in @(Get-ChildItem -LiteralPath $SharedRuntime -Force -ErrorAction SilentlyContinue)) {
    $n = $item.Name
    if ($allowExtra -contains $n) { continue }
    if ($pkgTop -contains $n) { continue }
    $extraTop += $n
  }
  # 安装后逐项核对同样读同一份清单（函数作用域不外泄，这里局部重读）。
  $manifestForCheck = $null
  $manifestForCheckPath = Join-Path $Pkg "tools\install-manifest.json"
  if (Test-Path -LiteralPath $manifestForCheckPath) {
    try { $manifestForCheck = Get-Content -LiteralPath $manifestForCheckPath -Raw -Encoding UTF8 | ConvertFrom-Json } catch {}
  }
  $entrypointsForCheck = @("memory.cmd", "start-gui.cmd", "start-mcp-http.cmd")
  if ($manifestForCheck -and $manifestForCheck.entrypoints) { $entrypointsForCheck = @($manifestForCheck.entrypoints) }
  $runtimeChecksForCheck = @("tools/change-gate.mjs", "tools/selfcheck-package.mjs", "tools/install-manifest.json", ("REVIEW-" + $RuntimeVersion + ".md"))
  if ($manifestForCheck -and $manifestForCheck.runtimeChecks) {
    $runtimeChecksForCheck = @($manifestForCheck.runtimeChecks | ForEach-Object { ([string]$_).Replace("{{version}}", $RuntimeVersion) })
  }
  $filesForCheck = @("local-memory.ts", "README.md", "BLUEPRINT.md", "CHANGELOG.md")
  if ($manifestForCheck -and $manifestForCheck.files) {
    $filesForCheck = @($manifestForCheck.files | ForEach-Object { ([string]$_).Replace("{{version}}", $RuntimeVersion) })
  }
  $mustHave = @(
    "local-memory.ts",
    "skills\local-memory\SKILL.md",
    "tests\recall-accuracy-synth.mjs"
  )
  foreach ($f in @($filesForCheck + $entrypointsForCheck + $runtimeChecksForCheck)) {
    $mustHave += (([string]$f) -replace '/', '\')
  }
  $mustHave = @($mustHave | Select-Object -Unique)
  if ($UsingSystemNode) { $mustHave += "runtime\system-node.json" } else { $mustHave += "runtime\win32-x64\node.exe" }
  $missing = @($mustHave | Where-Object { -not (Test-Path -LiteralPath (Join-Path $SharedRuntime $_)) })
  if ($missing.Count) {
    # 1.5.14-fixed r2（D9）：安装清单关键文件缺失 = 硬失败。
    throw ("运行时缺少清单要求的关键文件（校验失败）: " + ($missing -join ", ") + "；备份: " + $script:LastBackupPath)
  } elseif ($extraTop.Count) {
    # 非阻断警告：包外旧文件/用户文件不单独判失败，由 change-gate 兜底。
    Write-Warn ("[非阻断警告] 运行时存在包外旧文件: " + ($extraTop -join ", "))
  } else {
    Write-Ok "运行时清单核对通过（关键文件齐全，无包外旧文件）"
  }
} else {
  Write-Dry "核对运行时全量文件清单"
}

Write-Step "检查自包含性（安装后不依赖安装包）"
if ($DryRun) {
  Write-Dry ("检查运行时不变量 -> " + $SharedRuntime)
  Write-Dry "检查宿主配置是否引用安装包路径"
} else {
  $required = @(
    "engine\cli.mjs",
    "engine\hook-bridge.mjs",
    "engine\hook-launcher.mjs",
    "engine\mcp-server.mjs",
    "engine\mcp-http.mjs",
    "engine\http-body.mjs",
    "engine\cache-audit.mjs",
    "engine\version.mjs",
    "engine\shard.mjs",
    "models\bge-small-zh-v1.5\onnx\model_quantized.onnx",
    "node_modules\onnxruntime-node\dist\ort-bundle.cjs",
    "package.json",
    "install.ps1",
    "tools\change-gate.mjs",
    "tools\selfcheck-package.mjs",
    "tools\install-manifest.json",
    ("REVIEW-" + $RuntimeVersion + ".md"),
    "skills\agent-local-memory-journal\SKILL.md",
    "adapters\loomy\install.ps1"
  )
  if ($UsingSystemNode) { $required += "runtime\system-node.json" } else { $required += "runtime\win32-x64\node.exe" }
  $missing = @($required | Where-Object { -not (Test-Path (Join-Path $SharedRuntime $_)) })
  if ($missing.Count) {
    # 1.5.14-fixed r2（D9）：自包含关键文件缺失 = 硬失败。
    throw ("运行时缺少自包含关键文件（校验失败）: " + ($missing -join ", ") + "；备份: " + $script:LastBackupPath)
  } else {
    Write-Ok "运行时关键文件齐全（engine/models/node_modules）"
  }

  if ($ocDir -and (Test-Path $ocDir) -and ($ocDir -ne $SharedRuntime)) {
    $pluginNeeds = @(
      "local-memory.ts",
      "engine\shard.mjs",
      "engine\gui-server.mjs",
      "gui\index.html",
      "models\bge-small-zh-v1.5\onnx\model_quantized.onnx",
      "node_modules\onnxruntime-node\dist\ort-bundle.cjs"
    )
    $pluginMissing = @($pluginNeeds | Where-Object { -not (Test-Path (Join-Path $ocDir $_)) })
    if ($pluginMissing.Count) {
      # 1.5.14-fixed r2（D9）：目标 OpenCode 插件关键文件缺失 = 硬失败。
      throw ("OpenCode 插件缺少关键文件（校验失败）: " + ($pluginMissing -join ", ") + "；备份: " + $script:LastBackupPath)
    } else {
      Write-Ok "OpenCode 插件自包含（engine/gui/models/node_modules）"
    }
  }

  $checkFiles = @(
    (Join-Path $SharedRuntime "memory.cmd"),
    (Join-Path $SharedRuntime "start-gui.cmd"),
    (Join-Path $HomeDir ".agent-memory\bin\memory.cmd"),
    (Join-Path $HomeDir ".agent-memory\bin\mcp-server.cmd"),
    (Join-Path $HomeDir ".codex\hooks.json"),
    (Join-Path $HomeDir ".workbuddy\settings.json"),
    (Join-Path $HomeDir ".pi\agent\mcp.json"),
    (Join-Path $HomeDir ".pi\agent\extensions\agent-memory.ts"),
    (Join-Path $HomeDir ".config\opencode\skills\agent-local-memory-journal\SKILL.md"),
    (Join-Path $HomeDir ".config\opencode\skills\local-memory\SKILL.md"),
    (Join-Path $HomeDir ".config\opencode\skills\project-governance\SKILL.md"),
    (Join-Path $HomeDir ".codex\skills\agent-local-memory-journal\SKILL.md"),
    (Join-Path $HomeDir ".codex\skills\project-governance\SKILL.md")
  ) | Where-Object { Test-Path $_ }
  $leaks = @()
  # 从共享运行时内部重跑安装时，$Pkg 就是运行时，路径相等属正常，不做“引用安装包”误判。
  if ($Pkg -ne $SharedRuntime) {
    foreach ($f in $checkFiles) {
      try {
        if ((Get-Content $f -Raw -ErrorAction Stop) -match [regex]::Escape($Pkg)) { $leaks += $f }
      } catch {}
    }
  }
  if ($leaks.Count) {
    # 非阻断警告：仅提示包路径引用，由 change-gate --post-install 兜底。
    Write-Warn ("[非阻断警告] 以下文件仍引用安装包路径，请检查: " + ($leaks -join ", "))
  } else {
    Write-Ok "宿主配置/skill 未引用安装包路径"
  }
}

# 1.4.6：被占用文件清单（重启宿主后重跑安装器可补齐）
if (-not $DryRun -and $script:PendingReplace.Count -gt 0) {
  $pendingFile = Join-Path $HomeDir ".agent-memory\pending-replace.json"
  try {
    New-Item -ItemType Directory -Force -Path (Split-Path $pendingFile) | Out-Null
    Write-Utf8NoBom $pendingFile (ConvertTo-JsonText ([pscustomobject]@{ at = (Get-Date).ToString("o"); version = $RuntimeVersion; releaseLabel = $ReleaseLabel; files = @($script:PendingReplace) }))
    Write-Warn ("有 " + $script:PendingReplace.Count + " 个文件被占用，清单: " + $pendingFile + "（重启宿主后重跑安装器可补齐）")
  } catch {}
}

if ($script:LogPath) {
  $level = if ($script:WarnCount -gt 0) { "WARN" } else { "SUCCESS" }
  Write-Log $level "summary" ("ok=" + $script:OkCount + " warn=" + $script:WarnCount + " err=0 target=" + $Target) ("run=" + $script:RunId)
  Write-Host ""
  Write-Host ("安装日志（单文件，追加）: " + $script:LogPath)
  Write-Host ("  本次 run: " + $script:RunId + "；查看本次: Select-String '" + $script:RunId + "' " + $script:LogPath)
  Write-Host "  排查/调教时把这一个文件发回即可；失败行以 ERROR 开头。"
}

# 1.4.6（评审 P3-3）：提权后把运行时 ACL 归还原用户，避免后续普通用户写不进去。
if (-not $DryRun -and $OriginalUser) {
  try {
    & icacls $SharedRuntime /grant:r ($OriginalUser + ':(OI)(CI)F') /T /C /Q 2>&1 | Out-Null
    Write-Ok ("运行时 ACL 已授予原用户 " + $OriginalUser)
  } catch {
    Write-Warn ("运行时 ACL 归还原用户失败: " + $_.Exception.Message)
  }
}

# ── 6.5 变更门禁（U-32，强制）：安装后校验版本/构建/技能，失败即中止 ──
if (-not $DryRun) {
  Write-Step "变更门禁（安装后自检）"
  & $NodeExe (Join-Path $Pkg "tools\change-gate.mjs") --post-install --home $HomeDir --runtime-dir $SharedRuntime
  if ($LASTEXITCODE -ne 0) {
    Write-Host "[fail] 安装后自检未通过，安装失败（U-32）" -ForegroundColor Red
    exit 1
  }
  Write-Ok "变更门禁（安装后）通过"
}

# ── 7. 最终结论（明确告诉用户成功还是失败） ──
$guiHealth = $null
if (-not $DryRun) {
  # 收尾阶段 GUI 可能仍在初始化（大库迁移/向量加载）：重试 40 次（约 12s），
  # 并以 gui.pid 进程存活作兜底，避免刚装好后摘要误报「GUI: 未运行」（2026-12-03 演练实测）。
  for ($i = 0; $i -lt 40; $i++) {
    $guiHealth = Get-GuiHealth $GuiPort
    if ($guiHealth -and [string]$guiHealth.name -eq "agent-memory") { break }
    Start-Sleep -Milliseconds 300
  }
}
$guiPidAlive = $false
if (-not $DryRun) {
  try {
    $guiPidFile = Join-Path (Join-Path $HomeDir ".agent-memory") "gui.pid"
    if (Test-Path -LiteralPath $guiPidFile) {
      $guiPidRaw = Get-Content -LiteralPath $guiPidFile -Raw -ErrorAction SilentlyContinue | ConvertFrom-Json
      if ($guiPidRaw -and $guiPidRaw.pid) {
        $guiPidAlive = [bool](Get-Process -Id ([int]$guiPidRaw.pid) -ErrorAction SilentlyContinue)
      }
    }
  } catch {}
}
Write-Host ""
if ($DryRun) {
  Write-Host "=== DryRun 完成（未修改磁盘） ===" -ForegroundColor Cyan
} elseif ($script:WarnCount -gt 0) {
  Write-Host ("=== 安装完成，但有 " + $script:WarnCount + " 条警告 ===") -ForegroundColor Yellow
} else {
  Write-Host "=== 安装完成（成功） ===" -ForegroundColor Green
}
Write-Host ("  版本: " + $VersionLine)
Write-Host ("  目标: " + $Target)
Write-Host ("  运行时: " + $SharedRuntime)
Write-Host ("  数据目录: " + (Join-Path $HomeDir ".agent-memory") + "（未改动）")
try { Write-Host ("  运行时所有者: " + (Get-Acl -LiteralPath $SharedRuntime).Owner) } catch {}
if ($DryRun) {
  Write-Host "  GUI: 未启动（DryRun）"
} elseif ($guiHealth -and [string]$guiHealth.name -eq "agent-memory") {
  Write-Host ("  GUI: http://127.0.0.1:" + $GuiPort + "（v" + $guiHealth.version + "）")
} elseif ($guiPidAlive) {
  Write-Host ("  GUI: 进程运行中（端口 " + $GuiPort + "，健康检查未响应；可用 memory gui 重启）")
} else {
  Write-Host "  GUI: 未运行；执行 memory gui 启动"
}
Write-Host ("  结果: ok=" + $script:OkCount + " warn=" + $script:WarnCount)
if ($script:WarnCount -gt 0) {
  Write-Host "  有警告：查看上方 [warn] 行；必要时重启宿主后重跑安装器。" -ForegroundColor Yellow
}
Write-Host "  下一步: 重启宿主的会话后生效；管理界面执行 memory gui"
if ($script:HardSkip -gt 0) {
  Write-Host ("  被跳过宿主: " + (($script:HardSkipHosts | Select-Object -Unique) -join "、") + "（配置损坏/结构异常，未修改原文件；请修复后重跑）") -ForegroundColor Red
  Write-Host ""
  exit 1
}
Write-Host ""
exit 0
