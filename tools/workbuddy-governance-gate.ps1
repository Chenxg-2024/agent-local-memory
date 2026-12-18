param()
# 运行时路径不得写死作者机器；按用户指针解析，找不到才回退默认目录。
$homeDir = [Environment]::GetFolderPath('UserProfile')
$rt = Join-Path $homeDir '.config\opencode\plugins\agent-local-memory'
foreach ($p in @((Join-Path $homeDir '.config\agent-local-memory\runtime.json'), (Join-Path $homeDir '.agent-memory\runtime.json'))) {
  if (Test-Path -LiteralPath $p) {
    try {
      $j = Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($j -and $j.path) { $rt = [string]$j.path }
    } catch {}
  }
}
$node = Join-Path $rt 'runtime\win32-x64\node.exe'
$gate = Join-Path $rt 'engine\governance-gate.mjs'

$stdin = [Console]::OpenStandardInput()
$ms = New-Object IO.MemoryStream
$stdin.CopyTo($ms)
$b = $ms.ToArray()
if ($b.Length -ge 2 -and $b[0] -eq 255 -and $b[1] -eq 254) {
  $raw = [Text.Encoding]::Unicode.GetString($b, 2, $b.Length - 2)
} elseif ($b.Length -ge 2 -and $b[0] -eq 254 -and $b[1] -eq 255) {
  $raw = [Text.Encoding]::BigEndianUnicode.GetString($b, 2, $b.Length - 2)
} elseif ($b.Length -ge 2 -and $b[1] -eq 0) {
  $raw = [Text.Encoding]::Unicode.GetString($b)
} else {
  $raw = [Text.Encoding]::UTF8.GetString($b)
}
if (-not $raw.Trim()) { Write-Output '{}'; exit 0 }

$tmp = [IO.Path]::GetTempFileName()
[IO.File]::WriteAllText($tmp, $raw, (New-Object Text.UTF8Encoding($false)))
try {
  & $node $gate --input $tmp
} finally {
  [IO.File]::Delete($tmp)
}
