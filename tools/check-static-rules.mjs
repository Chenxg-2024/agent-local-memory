// 1.5.14-fixed r3（U-38）：脚本静态规则集（补充 check-ps-vars 的未定义变量/语法门禁）。
// 规则：
//   A. Windows PowerShell 5.1 写配置禁用 Set-Content/Add-Content/Out-File -Encoding UTF8（会带 BOM；统一 WriteAllText + UTF8Encoding($false)）；用 PowerShell AST CommandAst 检查（注释/字符串不误报）。
//   B. install.ps1 的 Ask-CloseHost 必须依据 opencode/all 或共享运行时/包位于 .config\opencode\plugins 判断占用（静态断言）。
//   C. tools/change-gate.mjs 的 --full 调 run-all 必须带 --concurrency 4 --timeout 120（防回退）。
// 用法：node tools/check-static-rules.mjs [--json]
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, writeFileSync, unlinkSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { scriptsDirOf } from "../engine/project-paths.mjs";

const W = dirname(dirname(fileURLToPath(import.meta.url)));
const jsonOut = process.argv.includes("--json");
const results = [];
const add = (rule, ok, detail) => results.push({ rule, ok: !!ok, detail: String(detail || "") });

function psFiles() {
  const files = [];
  const addFile = (p) => { if (existsSync(p)) files.push(resolve(p)); };
  const sd = scriptsDirOf(W);
  addFile(join(sd, "install.ps1"));
  addFile(join(sd, "uninstall.ps1"));
  const ad = join(W, "adapters");
  if (existsSync(ad)) for (const d of readdirSync(ad).sort()) addFile(join(ad, d, "install.ps1"));
  return files;
}

// ── A. PS AST：Set-Content/Add-Content/Out-File -Encoding UTF8 ──
function checkEncodingRule(files) {
  const quotePs = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  const psScript = `
$ErrorActionPreference = 'Stop'
try { [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false) } catch {}
$files = @(${files.map(quotePs).join(", ")})
$violations = @()
foreach ($f in $files) {
  $tokens = $null; $errors = $null; $ast = $null
  try { $ast = [System.Management.Automation.Language.Parser]::ParseFile($f, [ref]$tokens, [ref]$errors) } catch { continue }
  if (-not $ast) { continue }
  foreach ($c in @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.CommandAst] }, $true))) {
    $name = ''
    try { $name = [string]$c.GetCommandName() } catch {}
    if (@('Set-Content','Add-Content','Out-File') -notcontains $name) { continue }
    $els = @($c.CommandElements)
    for ($i = 0; $i -lt $els.Count; $i++) {
      $e = $els[$i]
      if ($e -is [System.Management.Automation.Language.CommandParameterAst] -and ([string]$e.ParameterName -ieq 'Encoding')) {
        $arg = $null
        if ($e.Argument) { $arg = $e.Argument }
        elseif ($i + 1 -lt $els.Count) { $arg = $els[$i + 1] }
        $val = ''
        if ($arg) { $val = ([string]$arg.Extent.Text).Trim('"', "'") }
        if ($val -ieq 'UTF8') {
          $violations += [pscustomobject]@{ file = $f; line = [int]$c.Extent.StartLineNumber; cmd = $name; value = $val }
        }
      }
    }
  }
}
[Console]::Out.Write((ConvertTo-Json -InputObject @{ violations = @($violations) } -Depth 6 -Compress))
`;
  const tmp = join(tmpdir(), "tmp-ps-static-" + process.pid + "-" + Date.now() + ".ps1");
  let run = null;
  for (const cmd of ["powershell.exe", "powershell", "pwsh"]) {
    try {
      writeFileSync(tmp, "\uFEFF" + psScript, "utf8");
      const r = spawnSync(cmd, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", tmp], { encoding: "utf8", timeout: 120000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
      if (r.error && r.error.code === "ENOENT") continue;
      run = r;
      break;
    } finally {
      try { unlinkSync(tmp); } catch {}
    }
  }
  if (!run) {
    add("U-38 A 禁 BOM 写入（PS AST）", true, "SKIP：未找到 PowerShell");
    return;
  }
  let parsed = null;
  try { parsed = JSON.parse(String(run.stdout || "").trim()); } catch {}
  if (!parsed) {
    add("U-38 A 禁 BOM 写入（PS AST）", false, "AST 输出无法解析：" + String(run.stderr || run.stdout || "").slice(0, 200));
    return;
  }
  const arr = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);
  const vs = arr(parsed.violations);
  add(
    "U-38 A 禁 BOM 写入（PS AST，5.1 下 Set-Content -Encoding UTF8）",
    vs.length === 0,
    vs.length ? vs.map((v) => v.file + ":" + v.line + " " + v.cmd + " -Encoding " + v.value).join(" | ") : "0 违规（" + files.length + " 个 PowerShell 文件）",
  );
}

// ── B. Ask-CloseHost 条件静态断言 ──
function checkAskCloseHost() {
  const p = join(scriptsDirOf(W), "install.ps1");
  let block = "";
  try {
    const t = readFileSync(p, "utf8");
    const i = t.indexOf("function Ask-CloseHost");
    const j = i >= 0 ? t.indexOf("\nfunction ", i + 10) : -1;
    block = i >= 0 ? t.slice(i, j > i ? j : undefined) : "";
  } catch {}
  const need = [
    ["$runtimeInOpenCode", /\$runtimeInOpenCode\s*=/],
    ["opencode/all 条件", /@\(\s*"opencode"\s*,\s*"all"\s*\)/],
    ["plugins 目录前缀", /\.config\\opencode\\plugins/],
    ["非必要检查直接放行", /if\s*\(\s*-not\s*\$needsOpenCodeCheck\s*\)\s*\{\s*return\s+\$true\s*\}/],
    ["检查宿主进程", /Get-HostProcesses/],
  ];
  const miss = need.filter(([, re]) => !re.test(block)).map(([n]) => n);
  add("U-38 B Ask-CloseHost 占用判断条件", miss.length === 0, miss.length ? "缺少: " + miss.join(",") : "条件齐全");
}

// ── C. change-gate --full 调 run-all 参数断言 ──
function checkChangeGateArgs() {
  let line = "";
  try {
    const t = readFileSync(join(W, "tools", "change-gate.mjs"), "utf8");
    line = (t.match(/run\("run-all\.mjs"[^\n]*\)/) || [""])[0];
  } catch {}
  const ok = /"--concurrency"\s*,\s*"4"/.test(line) && /"--timeout"\s*,\s*"120"/.test(line);
  add("U-38 C change-gate --full 全量参数（--concurrency 4 --timeout 120）", ok, line ? line.trim().slice(0, 160) : "未找到 run(\"run-all.mjs\", ...) 调用");
}

const files = psFiles();
if (files.length === 0) add("U-38 PowerShell 文件集合", false, "未找到 install.ps1/uninstall.ps1/adapters/*/install.ps1");
else checkEncodingRule(files);
checkAskCloseHost();
checkChangeGateArgs();

const bad = results.filter((r) => !r.ok);
const ok = bad.length === 0;
if (jsonOut) console.log(JSON.stringify({ ok, results }, null, 2));
else {
  for (const r of results) console.log((r.ok ? "PASS  " : "FAIL  ") + r.rule + (r.detail ? "  :: " + r.detail : ""));
  console.log(ok ? "STATIC RULES OK(" + results.length + ")" : "STATIC RULES FAIL(" + bad.length + "/" + results.length + ")");
}
process.exit(ok ? 0 : 1);
