@echo off
if exist "%~dp0..\programfiles\agent-memory-cross\package.json" goto dev
goto local

:dev
cd /d "%~dp0..\programfiles\agent-memory-cross"
where node >nul 2>nul
if errorlevel 1 goto devbundled
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=5)?0:1)" >nul 2>nul
if errorlevel 1 goto devbundled
node "%~dp0..\programfiles\agent-memory-cross\engine\cli.mjs" gui %*
goto :eof
:devbundled
if not exist "%~dp0..\programfiles\agent-memory-cross\runtime\win32-x64\node.exe" goto missing
"%~dp0..\programfiles\agent-memory-cross\runtime\win32-x64\node.exe" "%~dp0..\programfiles\agent-memory-cross\engine\cli.mjs" gui %*
goto :eof

:local
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 goto localbundled
node -e "const v=process.versions.node.split('.').map(Number);process.exit(v[0]>22||(v[0]===22&&v[1]>=5)?0:1)" >nul 2>nul
if errorlevel 1 goto localbundled
node "%~dp0engine\cli.mjs" gui %*
goto :eof
:localbundled
if not exist "%~dp0runtime\win32-x64\node.exe" goto missing
"%~dp0runtime\win32-x64\node.exe" "%~dp0engine\cli.mjs" gui %*
goto :eof

:missing
echo [agent-memory] Node.js 22.5+ not found and bundled runtime is missing. 1>&2
exit /b 1
