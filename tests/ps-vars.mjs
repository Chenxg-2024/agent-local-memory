// 1.5.14-fixed r2：PowerShell 静态变量/语法门禁测试（AST，正例 + 负例 + ignore）。
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const tool = join(root, "tools", "check-ps-vars.mjs");
let fail = 0;
const check = (name, ok, detail = "") => {
  console.log((ok ? "PASS" : "FAIL") + "  " + name + (detail ? "  :: " + detail : ""));
  if (!ok) fail++;
};

const dir = mkdtempSync(join(tmpdir(), "am-psvars-"));
function runFile(name, content) {
  const f = join(dir, name);
  writeFileSync(f, content, "utf8");
  const r = spawnSync(process.execPath, [tool, "--file", f], { encoding: "utf8", timeout: 120000 });
  return { code: r.status, out: String(r.stdout || "") + String(r.stderr || "") };
}

try {
  const ok = runFile(
    "tmp-psvars-ok.ps1",
    `param([string]$Name = "x")
$count = 1
foreach ($i in 1..3) { $count += $i }
Write-Output ("$Name $count $($script:Name) $($local:count) $($args.Count) $PSScriptRoot")
function Show-It { param($v) Write-Output $v }
Show-It $count
`,
  );
  if (/SKIP/.test(ok.out)) {
    console.log("SKIP  当前环境无 PowerShell，按工具约定跳过");
    console.log("\nPS-VARS TEST SKIP");
    process.exit(0);
  }
  check("正例通过（param/赋值/foreach/命名空间/自动变量/函数参数）", ok.code === 0 && /PS-VARS OK\(1\)/.test(ok.out), ok.out.slice(0, 220));

  const undef = runFile("tmp-psvars-undef.ps1", "$okVar = 1\nWrite-Output $neverDefinedVariable\n");
  check(
    "未定义变量被拦截并定位",
    undef.code !== 0 && /未定义变量: \$neverDefinedVariable/.test(undef.out) && /PS-VARS FAIL\(1\/1\)/.test(undef.out),
    undef.out.slice(0, 260),
  );

  const syntax = runFile("tmp-psvars-syntax.ps1", "function Broken {\n  param($a)\n  if ($a) {\n");
  check("语法错误被拦截", syntax.code !== 0 && /语法错误|PS-VARS FAIL/.test(syntax.out), syntax.out.slice(0, 260));

  const ign = runFile("tmp-psvars-ignore.ps1", "# ps-vars: ignore\nWrite-Output $ignoredUndefined\n");
  check("ignore 注释跳过该文件", ign.code === 0 && /SKIP/.test(ign.out) && /# ps-vars: ignore/.test(ign.out), ign.out.slice(0, 220));

  const scan = spawnSync(process.execPath, [tool], { encoding: "utf8", timeout: 180000 });
  const scanOut = String(scan.stdout || "") + String(scan.stderr || "");
  check("仓库 PowerShell 全量扫描通过", scan.status === 0 && /PS-VARS OK\(\d+\)/.test(scanOut), scanOut.slice(-260));
} finally {
  try { rmSync(dir, { recursive: true, force: true }); } catch {}
}

console.log(fail === 0 ? "\nPS-VARS TEST OK" : "\nPS-VARS TEST FAIL " + fail);
process.exit(fail === 0 ? 0 : 1);
