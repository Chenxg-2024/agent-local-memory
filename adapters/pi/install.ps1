# agent-local-memory: Pi 安装器（Windows）
# 安装 skill + 自包含运行时 + 原生 extension +（可选）MCP。
# 运行时复制到 ~/.pi/agent/agent-memory/，之后包目录可移走/删除，Pi 仍可用。
# 用法：
#   .\install.ps1 [-DataDir DIR] [-NoMcp] [-NoExtension] [-DryRun]
# 说明：extension 拥有完整系统权限；脚本只复制本包内已审阅的文件。
[CmdletBinding()]
param(
  [string]$DataDir = "",
  [string]$Runtime = "",
  [string]$HomeRoot = $HOME,
  [switch]$NoMcp,
  [switch]$NoExtension,
  [switch]$DryRun
)

$ErrorActionPreference = "Stop"
$Pkg = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
$PiHome = Join-Path $HomeRoot ".pi\agent"
if (-not $Runtime) {
  $ptr = Join-Path $HomeRoot ".config\agent-local-memory\runtime.json"
  if (Test-Path $ptr) {
    try {
      $p = [string]((Get-Content $ptr -Raw | ConvertFrom-Json).path)
      if ($p -and (Test-Path (Join-Path $p "engine\cli.mjs"))) { $Runtime = $p }
    } catch {}
  }
}
if (-not $Runtime) {
  $ocRoot = Join-Path $HomeRoot ".config\opencode\plugins"
  $candidate = ""
  if (Test-Path $ocRoot) {
    $candidate = (Get-ChildItem $ocRoot -Directory -Force -ErrorAction SilentlyContinue |
      Where-Object { $_.Name -match '^agent-local-memory([-.]|$)' -and (Test-Path (Join-Path $_.FullName "engine\cli.mjs")) } |
      Sort-Object LastWriteTime -Descending |
      Select-Object -First 1).FullName
  }
  if (-not $candidate) {
    $candidate = if (Test-Path (Join-Path $HomeRoot ".config\opencode")) {
      Join-Path $HomeRoot ".config\opencode\plugins\agent-local-memory"
    } else {
      Join-Path $HomeRoot ".config\agent-local-memory\runtime"
    }
  }
  $Runtime = $candidate
}
$Runtime = [System.IO.Path]::GetFullPath($Runtime)
$SkillDir = Join-Path $PiHome "skills\agent-local-memory-journal"
$ExtDir = Join-Path $PiHome "extensions"
$ExtFile = Join-Path $ExtDir "agent-memory.ts"
$McpJson = Join-Path $PiHome "mcp.json"
$Cli = ((Join-Path $Runtime "engine\cli.mjs") -replace "\\", "/")
$Mcp = ((Join-Path $Runtime "engine\mcp-server.mjs") -replace "\\", "/")
$Data = if ($DataDir) { (Resolve-Path $DataDir).Path -replace "\\", "/" } else { "" }
# MCP 显式钉住数据目录与来源标签，避免按进程 cwd 解析到空库、且统计能看到 pi。
$McpData = if ($Data) { $Data } else { (Join-Path $HomeRoot ".agent-memory") -replace "\\", "/" }

Write-Host "=== agent-local-memory Pi 安装器 ==="
Write-Host "package : $Pkg"
Write-Host "pi home : $PiHome"
Write-Host "runtime : $Runtime"
Write-Host "cli     : $Cli"
if ($Data) { Write-Host "data    : $Data" }

if ($DryRun) {
  Write-Host "[dry] 复制 engine/models/node_modules -> $Runtime"
  Write-Host "[dry] 复制 skill -> $SkillDir"
  if (-not $NoExtension) { Write-Host "[dry] 写 extension -> $ExtFile" }
  if (-not $NoMcp) { Write-Host "[dry] 写 MCP -> $McpJson（指向 $Mcp）" }
  exit 0
}

# ── 1. 自包含运行时（engine + models + onnxruntime） ──
New-Item -ItemType Directory -Force -Path (Join-Path $Runtime "engine") | Out-Null
Copy-Item (Join-Path $Pkg "engine\*") (Join-Path $Runtime "engine") -Recurse -Force
if (Test-Path (Join-Path $Pkg "gui")) {
  New-Item -ItemType Directory -Force -Path (Join-Path $Runtime "gui") | Out-Null
  Copy-Item (Join-Path $Pkg "gui\*") (Join-Path $Runtime "gui") -Recurse -Force
}
if ((Test-Path (Join-Path $Pkg "models")) -and -not (Test-Path (Join-Path $Runtime "models"))) {
  New-Item -ItemType Directory -Force -Path (Join-Path $Runtime "models") | Out-Null
  Copy-Item (Join-Path $Pkg "models\*") (Join-Path $Runtime "models") -Recurse -Force
}
if ((Test-Path (Join-Path $Pkg "node_modules")) -and -not (Test-Path (Join-Path $Runtime "node_modules"))) {
  New-Item -ItemType Directory -Force -Path (Join-Path $Runtime "node_modules") | Out-Null
  Copy-Item (Join-Path $Pkg "node_modules\*") (Join-Path $Runtime "node_modules") -Recurse -Force
}
Copy-Item (Join-Path $Pkg "package.json") (Join-Path $Runtime "package.json") -Force
$bundleSrc = Join-Path $Pkg "node_modules\onnxruntime-node\dist\ort-bundle.cjs"
if (Test-Path $bundleSrc) {
  try {
    $bundleDst = Join-Path $Runtime "node_modules\onnxruntime-node\dist"
    New-Item -ItemType Directory -Force -Path $bundleDst | Out-Null
    Copy-Item $bundleSrc $bundleDst -Force
    Write-Host "[ ok ] 向量 bundle -> $bundleDst\ort-bundle.cjs"
  } catch {
    Write-Host ("[warn] 向量 bundle 复制失败: " + $_.Exception.Message)
  }
}
$Legacy = Join-Path $PiHome "agent-memory"
if ((Test-Path $Legacy) -and ((Resolve-Path $Legacy).Path -ne (Resolve-Path $Runtime).Path)) {
  Move-Item $Legacy ($Legacy + ".bak-" + (Get-Date -Format "yyyyMMddHHmmss")) -Force
  Write-Host "[ ok ] 旧 Pi 运行时已归档 -> $Legacy.bak-*"
}
Write-Host "[ ok ] runtime -> $Runtime"

# ── 2. skill ──
New-Item -ItemType Directory -Force -Path $SkillDir | Out-Null
$skillSrc = Join-Path $Pkg "skills\agent-local-memory-journal\SKILL.md"
$skillText = [IO.File]::ReadAllText($skillSrc, [Text.Encoding]::UTF8)
$runtimeNode = Join-Path $Runtime "runtime\win32-x64\node.exe"
$nodeRun = Join-Path $Runtime "runtime\node-run.cmd"
$nodeExe = if (Test-Path -LiteralPath $nodeRun) { $nodeRun } elseif (Test-Path -LiteralPath $runtimeNode) { $runtimeNode } else { "node" }
$govEntry = Join-Path $HomeRoot ".agent-memory\bin\governance.cmd"
$skillText = $skillText.Replace('{包目录}', $Runtime)
$skillText = $skillText.Replace('{RUNTIME}', $Runtime)
$skillText = $skillText.Replace('{NODE}', $nodeExe)
$skillText = $skillText.Replace('{GOVERNANCE}', $govEntry)
[IO.File]::WriteAllText((Join-Path $SkillDir "SKILL.md"), $skillText, (New-Object System.Text.UTF8Encoding($false)))
Write-Host "[ ok ] skill -> $SkillDir"

# ── 2.1 便携入口（与其他宿主共用；skill 只引用 ~/.agent-memory/bin） ──
$BinDir = Join-Path $HomeRoot ".agent-memory\bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$wrappers = @(
  @{ name = "memory.cmd"; target = (Join-Path $Runtime "engine\cli.mjs") },
  @{ name = "mcp-server.cmd"; target = (Join-Path $Runtime "engine\mcp-server.mjs") },
  @{ name = "mcp-http.cmd"; target = (Join-Path $Runtime "engine\mcp-http.mjs") }
)
foreach ($w in $wrappers) {
  $wrapperNode = if (Test-Path -LiteralPath $nodeRun) { $nodeRun } else { "node" }
  Set-Content -Path (Join-Path $BinDir $w.name) -Value ("@echo off`r`n`"" + $wrapperNode + "`" `"" + $w.target + "`" %*`r`n") -Encoding ASCII
}
Write-Host "[ ok ] 便携入口 -> $BinDir"

# ── 3. extension ──
if (-not $NoExtension) {
  New-Item -ItemType Directory -Force -Path $ExtDir | Out-Null
  if (Test-Path $ExtFile) {
    Copy-Item $ExtFile ($ExtFile + ".bak") -Force
    Write-Host "[ ok ] 旧 extension 已备份 -> $ExtFile.bak"
  }
  $nodeExe = (Get-Command node -ErrorAction SilentlyContinue).Source
  if (-not $nodeExe) { throw "找不到 node（需要 Node.js 22.5+）" }
  $helper = Join-Path $Pkg "tools\pi-extension.mjs"
  if (-not (Test-Path $helper)) { throw "缺少 Pi extension 编辑器: $helper" }
  & $nodeExe $helper (Join-Path $Pkg "adapters\pi\agent-memory.ts") $ExtFile $Cli $Data
  if ($LASTEXITCODE -ne 0) { throw "Pi extension 写入失败（exit=$LASTEXITCODE）" }
  Write-Host "[ ok ] extension -> $ExtFile"
}

# ── 4. MCP（写 Pi 自己的 mcp.json，指向自包含运行时） ──
if (-not $NoMcp) {
  if (Test-Path $McpJson) {
    Copy-Item $McpJson ($McpJson + ".bak-agent-local-memory") -Force
    $j = Get-Content $McpJson -Raw | ConvertFrom-Json
  } else {
    $j = [pscustomobject]@{ mcpServers = [pscustomobject]@{} }
  }
  if (-not $j.PSObject.Properties["mcpServers"]) {
    $j | Add-Member -NotePropertyName mcpServers -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  $entry = [pscustomobject]@{ command = "node"; args = @($Mcp, "--agent", "pi", "--data-dir", $McpData) }
  $j.mcpServers | Add-Member -NotePropertyName "agent-local-memory" -NotePropertyValue $entry -Force
  # 1.5.14-fixed r2：统一 UTF-8 无 BOM（PS 5.1 的 Set-Content -Encoding UTF8 会带 BOM，Pi 的 JSON 解析可能失败）。
  [IO.File]::WriteAllText($McpJson, (ConvertTo-Json -InputObject $j -Depth 20), (New-Object Text.UTF8Encoding($false)))
  Write-Host "[ ok ] MCP -> $McpJson"
}

Write-Host ""
Write-Host "验证："
Write-Host "  pi mcp list"
Write-Host "  pi --mode rpc --no-session   # get_commands 应看到 skill 与 memory-stats"
Write-Host ""
Write-Host "卸载："
Write-Host "  pi mcp remove agent-local-memory"
Write-Host "  删除 $SkillDir、$ExtFile、$Runtime"
