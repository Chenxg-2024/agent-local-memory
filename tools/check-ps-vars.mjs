// 1.5.14-fixed r2：PowerShell 静态门禁 —— 未定义变量 + 语法错误（AST，不只靠正则）。
// 用法：
//   node tools/check-ps-vars.mjs                 扫描 install.ps1 / uninstall.ps1 / adapters/*/install.ps1
//   node tools/check-ps-vars.mjs --file <path>   只检查指定文件（测试/单文件复核）
//   node tools/check-ps-vars.mjs --json          机器可读输出
// 说明：
//   - 通过本机 Windows PowerShell / pwsh 的官方解析器 [Parser]::ParseFile 建 AST；
//   - 文件内任意位置出现 `# ps-vars: ignore` 注释时跳过该文件；
//   - 无 PowerShell 环境时 SKIP 并以 0 退出（Linux/macOS 无 PS 的 CI 不阻塞）。
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const argv = process.argv.slice(2);
const jsonOut = argv.includes("--json");

function collectFiles() {
  const i = argv.indexOf("--file");
  if (i >= 0) {
    const p = argv[i + 1];
    return p ? [resolve(p)] : [];
  }
  const files = [];
  const seen = new Set();
  const add = (p) => {
    const key = resolve(p).toLowerCase();
    if (!seen.has(key) && existsSync(p)) {
      seen.add(key);
      files.push(resolve(p));
    }
  };
  const scriptsDir = scriptsDirOf(W);
  add(join(scriptsDir, "install.ps1"));
  add(join(scriptsDir, "uninstall.ps1"));
  const adaptersDir = join(W, "adapters");
  if (existsSync(adaptersDir)) {
    for (const d of readdirSync(adaptersDir).sort()) add(join(adaptersDir, d, "install.ps1"));
  }
  return files;
}

const files = collectFiles();
if (files.length === 0) {
  if (jsonOut) console.log(JSON.stringify({ ok: false, error: "没有找到要检查的 PowerShell 文件" }));
  else console.error("FAIL  没有找到要检查的 PowerShell 文件");
  process.exit(1);
}

const quotePs = (s) => "'" + String(s).replace(/'/g, "''") + "'";
const fileList = files.map(quotePs).join(", ");

const psScript = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$files = @(${fileList})
$auto = @('_','args','input','true','false','null','PSScriptRoot','PSCommandPath','MyInvocation','PSCmdlet','PSBoundParameters','PSItem','Matches','Error','ExecutionContext','Host','HOME','PID','PSVersionTable','LASTEXITCODE','OFS','PWD','StackTrace','This','PSHOME','PSEdition','PSModulePath','Profile','NestedPromptLevel','ShellId','foreach','switch')
$results = @()
foreach ($f in $files) {
  $tokens = $null
  $errors = $null
  $ast = $null
  try { $ast = [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors) } catch { $errors = @($_.Exception.Message) }
  $syntax = @()
  if ($errors) { foreach ($e in $errors) { $syntax += [string]$e } }
  $raw = ''
  try { $raw = [IO.File]::ReadAllText($f, [Text.Encoding]::UTF8) } catch {}
  $ignored = ($raw -match '(?m)^\\s*#\\s*ps-vars:\\s*ignore\\b')
  $defined = New-Object 'System.Collections.Generic.HashSet[string]' ([StringComparer]::OrdinalIgnoreCase)
  $defs = @()
  if ($ast) {
    foreach ($p in @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.ParameterAst] }, $true))) {
      if ($p -and $p.Name) { $defs += [string]$p.Name.VariablePath.UserPath }
    }
    foreach ($a in @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.AssignmentStatementAst] }, $true))) {
      $left = $a.Left
      if ($left -is [System.Management.Automation.Language.ConvertExpressionAst]) { $left = $left.Child }
      if ($left -is [System.Management.Automation.Language.VariableExpressionAst]) {
        $defs += [string]$left.VariablePath.UserPath
      } elseif ($left -is [System.Management.Automation.Language.ArrayLiteralAst]) {
        foreach ($el in $left.Elements) {
          $e2 = $el
          if ($e2 -is [System.Management.Automation.Language.ConvertExpressionAst]) { $e2 = $e2.Child }
          if ($e2 -is [System.Management.Automation.Language.VariableExpressionAst]) { $defs += [string]$e2.VariablePath.UserPath }
        }
      }
    }
    foreach ($fe in @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.ForEachStatementAst] }, $true))) {
      if ($fe.Variable) { $defs += [string]$fe.Variable.VariablePath.UserPath }
    }
  }
  foreach ($d in $defs) {
    $n = [string]$d
    if (-not $n) { continue }
    if ($n -match '^[a-z]+:') { $n = $n -replace '^[a-z]+:', '' }
    if ($n) { [void]$defined.Add($n) }
  }
  $undef = @()
  if ($ast -and -not $ignored) {
    foreach ($v in @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.VariableExpressionAst] }, $true))) {
      $name = [string]$v.VariablePath.UserPath
      if (-not $name) { continue }
      if ($name -match '^([a-z]+):') {
        $pfx = $Matches[1].ToLowerInvariant()
        if (@('script','local','global','private','variable') -notcontains $pfx) { continue }
        $base = $name -replace '^[a-z]+:', ''
        if ($base -and -not $defined.Contains($base)) { $undef += [pscustomobject]@{ name = $name; line = [int]$v.Extent.StartLineNumber } }
        continue
      }
      if ($auto -contains $name) { continue }
      if ($defined.Contains($name)) { continue }
      $undef += [pscustomobject]@{ name = ('$' + $name); line = [int]$v.Extent.StartLineNumber }
    }
  }
  $results += [pscustomobject]@{ file = $f; ignored = [bool]$ignored; syntax = @($syntax); undefined = @($undef) }
}
$payload = [pscustomobject]@{ ok = $true; results = @($results) }
[Console]::Out.Write((ConvertTo-Json -InputObject $payload -Depth 8 -Compress))
`;

function runWith(cmd) {
  // 写临时 .ps1 用 -File 执行（不拼接命令行，不用编码参数）；结束后清理。
  const tmp = join(tmpdir(), "tmp-ps-vars-" + process.pid + "-" + Date.now() + ".ps1");
  try {
    writeFileSync(tmp, "\uFEFF" + psScript, "utf8");
    return spawnSync(
      cmd,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmp],
      { encoding: "utf8", timeout: 120000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    );
  } finally {
    try { unlinkSync(tmp); } catch {}
  }
}

let run = null;
let usedCmd = "";
let lastErr = "";
for (const cmd of ["powershell.exe", "powershell", "pwsh"]) {
  const r = runWith(cmd);
  if (r.error && r.error.code === "ENOENT") { lastErr = String(r.error.message || r.error); continue; }
  run = r;
  usedCmd = cmd;
  break;
}
if (!run) {
  if (jsonOut) console.log(JSON.stringify({ ok: true, skipped: true, reason: "未找到 PowerShell（" + lastErr + "）" }));
  else console.log("SKIP  check-ps-vars：未找到 PowerShell（" + lastErr + "），跳过静态变量检查");
  process.exit(0);
}

const rawOut = String(run.stdout || "").replace(/^\uFEFF/, "").trim();
let parsed = null;
try {
  parsed = JSON.parse(rawOut);
} catch {}
if (!parsed || !Array.isArray(parsed.results)) {
  const msg = "PowerShell AST 检查输出无法解析（" + usedCmd + "，exit=" + run.status + "）：" + (rawOut || String(run.stderr || "")).slice(0, 400);
  if (jsonOut) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error("FAIL  " + msg);
  process.exit(1);
}

const asArr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
const results = parsed.results.map((r) => ({
  file: String(r.file || ""),
  ignored: !!r.ignored,
  syntax: asArr(r.syntax),
  undefined: asArr(r.undefined).map((u) => ({ name: String(u.name || ""), line: Number(u.line) || 0 })),
}));
const failed = results.filter((r) => !r.ignored && (r.syntax.length > 0 || r.undefined.length > 0));
const ok = failed.length === 0;

if (jsonOut) {
  console.log(JSON.stringify({ ok, engine: usedCmd, results }, null, 2));
} else {
  for (const r of results) {
    if (r.ignored) {
      console.log("SKIP  " + r.file + "  :: # ps-vars: ignore");
      continue;
    }
    const bad = r.syntax.length > 0 || r.undefined.length > 0;
    console.log((bad ? "FAIL  " : "PASS  ") + r.file);
    for (const s of r.syntax) console.log("      语法错误: " + s);
    for (const u of r.undefined) console.log("      未定义变量: " + u.name + " (line " + u.line + ")");
  }
  console.log(ok ? "PS-VARS OK(" + results.length + ")" : "PS-VARS FAIL(" + failed.length + "/" + results.length + ")");
}
process.exit(ok ? 0 : 1);
