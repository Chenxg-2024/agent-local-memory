@echo off
rem 1.5.14-fixed r2：agent-local-memory 主菜单入口（双击可用）
rem 注意：本文件必须是 GBK(936) + CRLF（系统 ANSI 代码页）；不要用 UTF-8 或切换控制台代码页，否则 cmd 多字节解析错位。
if /i "%~1"=="/help" goto :help
if /i "%~1"=="--help" goto :help
if /i "%~1"=="-h" goto :help
if /i "%~1"=="/status" goto :status
if /i "%~1"=="--status" goto :status
if /i "%~1"=="status" goto :status

:menu
echo.
echo ============================================
echo   agent-local-memory 安装器 主菜单
echo ============================================
echo   1. 安装 / 升级（选择目标宿主）
echo   2. 修复 / 补装（增量升级，跳过宿主注册）
echo   3. 状态检查（只读）
echo   4. 卸载（只清理安装器写入的内容）
echo   5. 退出
echo.
choice /c 12345 /n /m "请输入编号 [1-5]: "
if errorlevel 5 goto :done
if errorlevel 4 goto :uninstall
if errorlevel 3 goto :status_menu
if errorlevel 2 goto :repair
goto :install

:install
echo.
echo [step] 启动安装/升级...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1"
echo.
echo 安装结束。按任意键返回主菜单...
pause >nul
goto :menu

:repair
echo.
echo [step] 启动修复/补装（-UpgradeOnly）...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0install.ps1" -UpgradeOnly
echo.
echo 修复结束。按任意键返回主菜单...
pause >nul
goto :menu

:uninstall
echo.
echo 警告：卸载将移除 agent-local-memory 写入各宿主的插件/hook/skill 与共享运行时（不动 .agent-memory 记忆数据）。
choice /c YN /n /m "确认卸载？按 Y 继续，按 N 返回主菜单: "
if errorlevel 2 goto :menu
echo [step] 启动卸载...
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "%~dp0uninstall.ps1" -Only all
echo.
echo 卸载结束。按任意键返回主菜单...
pause >nul
goto :menu

:status
call :status_impl
if errorlevel 2 exit /b 2
if errorlevel 1 exit /b 1
exit /b 0

:status_menu
call :status_impl
echo.
echo 状态检查结束。按任意键返回主菜单...
pause >nul
goto :menu

:status_impl
rem 只读：PowerShell 解析运行时指针并优先用 <runtime>\runtime\win32-x64\node.exe 调 change-gate --runtime（不依赖 PATH 中的 node）
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -Command "$ErrorActionPreference='Stop'; $uhome=$HOME; $ptr=Join-Path $uhome '.config\agent-local-memory\runtime.json'; if(-not (Test-Path -LiteralPath $ptr)){ Write-Host '[fail] 未找到运行时指针'; exit 2 }; try { $j=Get-Content -LiteralPath $ptr -Raw | ConvertFrom-Json } catch { Write-Host '[fail] 运行时指针损坏'; exit 2 }; $rt=[string]$j.path; if(-not $rt -or -not (Test-Path -LiteralPath $rt)){ Write-Host '[fail] 运行时目录不存在'; exit 2 }; $gate=Join-Path $rt 'tools\change-gate.mjs'; if(-not (Test-Path -LiteralPath $gate)){ Write-Host '[fail] 缺少 tools\change-gate.mjs'; exit 2 }; $bundled=Join-Path $rt 'runtime\win32-x64\node.exe'; if(Test-Path -LiteralPath $bundled){ $node=$bundled } else { $cmd=Get-Command node -ErrorAction SilentlyContinue; if($cmd){ $node=$cmd.Source } else { $node='' } }; if(-not $node){ Write-Host '[fail] 未找到 node（包内与 PATH 均无）'; exit 2 }; & $node $gate --runtime --home $uhome --runtime-dir $rt; exit $LASTEXITCODE"
if errorlevel 2 exit /b 2
if errorlevel 1 exit /b 1
exit /b 0

:help
echo agent-local-memory 安装器主菜单
echo 用法: install.cmd            打开交互主菜单（双击）
echo       install.cmd /status    只读状态检查（优先用运行时自带 node，调 change-gate --runtime）
echo       install.cmd /help      显示本帮助
echo 菜单项: 1 安装/升级  2 修复/补装  3 状态检查  4 卸载  5 退出
exit /b 0

:done
exit /b 0
